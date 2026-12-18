"""Private hosted-fixture entry. Requires admitted namespace and cluster from caller."""

from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
import re
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.db.uow import UnitOfWork
from app.core.enums import CreditSegmentKind, Currency, PlanType, SubscriptionStatus
from app.modules.plans.dto import (
    CreatePlanDto, PlanSquadsDto, SetPlanDurationDto, UpdatePlanDto,
)
from app.modules.plans.repository import PlanRepository
from app.modules.subscriptions.credit_segment_repository import CreditSegmentRepository
from app.modules.subscriptions.dto import CreateCreditSegmentDto, CreateSubscriptionDto, PlanSnapshot
from app.modules.subscriptions.repository import SubscriptionRepository
from app.modules.users.dto import CreateUserDto
from app.modules.users.repository import UserRepository


_PRICE = Decimal("500.00")
_TERM_DAYS = 7
_PUBLIC_CODE = "cleanpay-synthetic-renew-s0"
_SQUAD = UUID(int=0x531)
_IDENTITY_KEYS = ("db", "actor", "oid", "addr", "port", "start", "version", "cluster")
COUNTS = text("""
    SELECT (SELECT count(*) FROM public.users),
           (SELECT count(*) FROM public.subscriptions),
           (SELECT count(*) FROM public.plans),
           (SELECT count(*) FROM public.transactions),
           (SELECT count(*) FROM public.subscription_purchase_idempotency)
""")
IDENTITY = text("""
    SELECT current_database() db, current_user actor, d.oid::bigint oid,
           inet_server_addr()::text addr, inet_server_port() port,
           pg_backend_pid() backend, extract(epoch from pg_postmaster_start_time())::text start,
           current_setting('server_version_num')::integer version,
           current_setting('transaction_read_only') ro,
           (SELECT system_identifier::text FROM pg_control_system()) cluster,
           pg_is_in_recovery() recovery
      FROM pg_database d WHERE d.datname=current_database()
""")


def _require(ok, why):
    if not ok:
        raise RuntimeError(why)


def _admit_url(dsn, expected_pg, revision):
    _require(revision in {"1058", "1069"}, "unexpected revision")
    _require(isinstance(expected_pg, dict)
             and all(key in expected_pg for key in (*_IDENTITY_KEYS, "backend")),
             "missing sealed cluster identity")
    url = make_url(dsn)
    _require(url.drivername == "postgresql+asyncpg" and url.host == "127.0.0.1"
             and url.port == 5432 and url.username == "postgres" and not url.query
             and isinstance(url.database, str)
             and (url.database == "cleanpay_synthetic_renew_s0"
                  or re.fullmatch(r"s0_[0-9a-f]{16}", url.database))
             and url.database == expected_pg["db"]
             and isinstance(url.password, str) and re.fullmatch(r"[a-f0-9]{64}", url.password),
             "unexpected synthetic database DSN")
    _require(expected_pg["actor"] == url.username
             and expected_pg["addr"] in {"127.0.0.1", "127.0.0.1/32"}
             and expected_pg["port"] == url.port
             and type(expected_pg["version"]) is int and expected_pg["version"] // 10000 == 17
             and type(expected_pg["backend"]) is int and expected_pg["backend"] > 0,
             "expected database outside isolated fixture")
    return url


async def _verify(session, expected_pg, revision, *, readonly):
    row = (await session.execute(IDENTITY)).mappings().one()
    _require(
        all(expected_pg[key] == row[key] for key in _IDENTITY_KEYS)
        and row["backend"] != expected_pg["backend"]
        and row["ro"] == ("on" if readonly else "off")
        and row["recovery"] is False,
        "database identity, write mode, or process differs from admission",
    )
    heads = (await session.execute(text("SELECT version_num FROM public.alembic_version"))).scalars()
    _require(heads.all() == [revision], "unexpected native schema revision")
    return row["backend"]


async def _write(session, expected_pg, revision):
    plans = PlanRepository(session)
    users = UserRepository(session)
    subscriptions = SubscriptionRepository(session)
    credits = CreditSegmentRepository(session)

    async with UnitOfWork(session):
        writer_pid = await _verify(session, expected_pg, revision, readonly=False)
        await session.execute(text("SELECT pg_advisory_xact_lock(769523911, 180071)"))
        _require(tuple((await session.execute(COUNTS)).one()) == (0, 0, 0, 0, 0), "fixture not empty")

        plan = await plans.create(CreatePlanDto(
            name="Synthetic renewal S0", public_code=_PUBLIC_CODE, type=PlanType.BOTH,
            traffic_limit=100, device_limit=3, allow_renewal=True,
        ))
        await plans.set_durations(plan.id, [
            SetPlanDurationDto(days=_TERM_DAYS, order_index=0, base_price=_PRICE),
        ])
        await plans.update_squads(plan.id, PlanSquadsDto(internal_squads=[_SQUAD], external_squad=None))
        plan = await plans.update(UpdatePlanDto(plan_id=plan.id, is_active=True))
        now = datetime.now(timezone.utc).replace(microsecond=0)
        expected = []
        for label, external_id, offset_days in (("owner", 78861, 4), ("peer", 78862, 6)):
            expiry = now + timedelta(days=offset_days)
            address = f"{label}-s0@example.invalid"
            user = await users.create(CreateUserDto(name="Synthetic buyer", telegram_id=external_id))
            await users.set_email(user.id, address)
            subscription = await subscriptions.create(CreateSubscriptionDto(
                user_id=user.id, remnawave_user_id=external_id, status=SubscriptionStatus.ACTIVE,
                traffic_limit=100, device_limit=3, expire_at=expiry,
                url=f"https://fixture.invalid/sub/{external_id}",
                plan_snapshot=PlanSnapshot.from_plan(
                    plan, price_paid=_PRICE, currency=Currency.RUB, duration_days=_TERM_DAYS,
                ),
            ))
            await credits.create(CreateCreditSegmentDto(
                subscription_id=subscription.id, kind=CreditSegmentKind.LEGACY, paid=_PRICE,
                currency=Currency.RUB, seconds=_TERM_DAYS * 86400, ends_at=expiry,
            ))
            expected.append((subscription.id, user.id, external_id, expiry, address))
        _require(len({item[0] for item in expected}) == len({item[1] for item in expected}) == 2,
                 "owner/peer not distinct")
        _require(tuple((await session.execute(COUNTS)).one()) == (2, 2, 1, 0, 0),
                 "seed did not create exactly expected native rows")
    _require(not session.in_transaction(), "native writer transaction did not close")
    return writer_pid, plan.id, expected


async def _read(session, expected_pg, revision, writer_pid, plan_id, expected):
    await session.execute(text("SET TRANSACTION READ ONLY"))
    _require(await _verify(session, expected_pg, revision, readonly=True) != writer_pid,
             "reader reused writer process")
    plan = await PlanRepository(session).get_by_id(plan_id)
    _require((plan.id, plan.public_code, plan.is_active, plan.allow_renewal, plan.is_trial,
              plan.internal_squads, [(d.days, d.base_price) for d in plan.renewable_durations()])
             == (plan_id, _PUBLIC_CODE, True, True, False, [_SQUAD], [(_TERM_DAYS, _PRICE)]),
             "fresh native plan readback mismatch")
    subscriptions = SubscriptionRepository(session)
    users = UserRepository(session)
    credits = CreditSegmentRepository(session)
    for sub_id, user_id, external_id, expiry, address in expected:
        user = await users.find_by_id(user_id)
        _require(user is not None, "fresh native user is absent")
        row = await subscriptions.get_by_id(sub_id)
        _require((user.id, user.telegram_id, user.email) == (user_id, external_id, address),
                 "fresh native user readback mismatch")
        _require((row.id, row.user_id, row.remnawave_user_id, row.status, row.expire_at,
                  row.plan_snapshot.plan_id, row.plan_snapshot.duration_days,
                  row.plan_snapshot.price_paid, row.plan_snapshot.currency)
                 == (sub_id, user_id, external_id, SubscriptionStatus.ACTIVE, expiry,
                     plan_id, _TERM_DAYS, _PRICE, Currency.RUB),
                 "fresh native subscription readback mismatch")
        segments = await credits.list_for(sub_id)
        _require([(c.kind, c.paid, c.currency, c.seconds, c.ends_at) for c in segments]
                 == [(CreditSegmentKind.LEGACY, _PRICE, Currency.RUB, _TERM_DAYS * 86400, expiry)],
                 "fresh native migrated term readback mismatch")
    _require(tuple((await session.execute(COUNTS)).one()) == (2, 2, 1, 0, 0),
             "unexpected rows, payments or fulfillment")


async def run_seed(*, dsn, expected_pg, revision):
    """Call only from the owning hosted fixture's checked nonroot netns."""
    stage = "admission"
    try:
        url = _admit_url(dsn, expected_pg, revision)
        options = dict(
            poolclass=NullPool, echo=False, hide_parameters=True,
            connect_args={"timeout": 5, "command_timeout": 15, "ssl": False},
        )
        stage = "native UoW; if commit uncertain do not retry in this database"
        writer = create_async_engine(url, **options)
        try:
            async with AsyncSession(writer, expire_on_commit=False, autoflush=False) as session:
                writer_pid, plan_id, expected = await _write(session, expected_pg, revision)
        finally:
            await writer.dispose()
        stage = "fresh read-only readback; fixture already committed"
        reader = create_async_engine(url, **options)
        try:
            async with AsyncSession(reader, autoflush=False) as session:
                await _read(session, expected_pg, revision, writer_pid, plan_id, expected)
        finally:
            await reader.dispose()
    except Exception as exc:
        # Keep only exception class/stage; SQL and bound credentials are not public evidence.
        raise RuntimeError(f"S0 SEED FAIL [{stage}]: {type(exc).__name__}") from None
    print(json.dumps({
        "result": "PASS", "revision": revision, "native_uow_commit": True,
        "independent_readonly_pg": True, "plan_days": _TERM_DAYS, "price": str(_PRICE),
        "subscriptions": 2, "users": 2, "legacy_credit_segments": 2,
        "transactions": 0, "fulfillment_records": 0, "renew_executed": False,
    }, sort_keys=True), flush=True)


if __name__ == "__main__":
    raise SystemExit("S0 fixture requires trusted hosted wrapper; direct invocation is disabled")
