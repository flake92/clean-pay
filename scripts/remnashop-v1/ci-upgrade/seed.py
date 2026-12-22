"""Synthetic migration fixture; does not initialize providers or panel SDKs."""
import asyncio
import os
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.core.config import AppConfig
from app.core.enums import Currency, DiscountSource, PaymentGatewayType, PlanType, PurchaseChannel, PurchaseType, SubscriptionStatus, TransactionStatus
from app.modules.plans.dto import CreatePlanDto, SetPlanDurationDto
from app.modules.plans.repository import PlanRepository
from app.modules.subscriptions.dto import CreateSubscriptionDto
from app.modules.subscriptions.repository import SubscriptionRepository
from app.modules.transactions.dto import CreateTransactionDto
from app.modules.transactions.repository import TransactionRepository
from app.modules.users.dto import CreateUserDto
from app.modules.users.repository import UserRepository
from tests.modules.subscriptions.factories import snapshot_from_plan


async def seed():
    if os.environ.get("DATABASE_HOST") != "127.0.0.1" or os.environ.get("DATABASE_NAME") != "cp_upgrade_forward" or os.environ.get("DATABASE_USER") != "cp_upgrade_fixture":
        raise RuntimeError("Only the disposable upgrade fixture database is allowed")
    engine = create_async_engine(AppConfig.get().database.dsn)
    try:
        async with AsyncSession(engine) as session, session.begin():
            users, plans = UserRepository(session), PlanRepository(session)
            subscriptions, transactions = SubscriptionRepository(session), TransactionRepository(session)
            user = await users.create(CreateUserDto(name="fixture-upgrade-owner"))
            peer = await users.create(CreateUserDto(name="fixture-upgrade-peer"))
            plan = await plans.create(CreatePlanDto(public_code="fixture-upgrade-plan", name="Fixture Upgrade",
                type=PlanType.BOTH, traffic_limit=100, device_limit=3))
            plan = await plans.set_durations(plan.id, [SetPlanDurationDto(days=30, order_index=0, base_price=Decimal("125"))])
            fixed = datetime(2030, 3, 10, 12, 0, tzinfo=timezone.utc)
            cents = Decimal("125.00")
            snap = snapshot_from_plan(plan, price_paid=cents, duration_days=30, currency=Currency.RUB)
            owned = await subscriptions.create(CreateSubscriptionDto(
                user_id=user.id, remnawave_user_id=777_001, status=SubscriptionStatus.ACTIVE,
                traffic_limit=100, device_limit=3, expire_at=fixed + timedelta(days=30),
                url="https://synthetic.invalid/upgrade-fixture", plan_snapshot=snap,
            ))
            async def order(owner_id, key, kind, target=None):
                return await transactions.create(CreateTransactionDto(user_id=owner_id, plan_id=plan.id,
                    plan_snapshot=snap, duration_days=30, currency=Currency.RUB, purchase_type=kind,
                    channel=PurchaseChannel.CABINET, target_subscription_id=target,
                    gateway_type=PaymentGatewayType.YOOKASSA, base_price=cents, discount_percent=0,
                    discount_source=DiscountSource.NONE, final_price=cents, anchor_base_price=cents,
                    anchor_final_price=cents, customer_email=None, idempotency_key=key,
                    expires_at=fixed, is_test=True))
            first = await order(user.id,"00000000-0000-4000-8000-000000000101",PurchaseType.NEW)
            assert await transactions.mark_status_if(first.id,TransactionStatus.PAID,
                current=frozenset({TransactionStatus.PENDING}), external_payment_id="fictional-receipt-upgrade-1")
            assert await transactions.mark_fulfilled(first.id,owned.id) is not None
            await order(user.id,"00000000-0000-4000-8000-000000000102",PurchaseType.RENEW,owned.id)
            await order(peer.id,"00000000-0000-4000-8000-000000000103",PurchaseType.NEW)
    finally:
        await engine.dispose()


asyncio.run(seed())
