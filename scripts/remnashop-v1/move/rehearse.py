"""Runs the move against synthetic fork data with RemnaShop 1.2's own migration code.

Usage, from a RemnaShop 1.2 backend checkout, with its environment and DATABASE_*
pointing at a scratch PostgreSQL that holds a migrated, empty fork database:

    PYTHONPATH=. python .../move/rehearse.py <empty fork 0064 database>
"""

import asyncio
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import asyncpg
from pydantic import EmailStr, TypeAdapter, ValidationError
from sqlalchemy.ext.asyncio import create_async_engine

from app.cli.legacy.migrate import migrate, upgrade_legacy_schema
from app.cli.legacy.panel import PanelIndex
from app.core.config import AppConfig
from app.core.enums import SubscriptionStatus
from app.modules.notifications.repository import NotificationRepository

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import push  # noqa: E402

config = AppConfig.get()
DB = config.database
EMAIL = TypeAdapter(EmailStr)
# The panel's own check: zod's e-mail pattern.
PANEL_EMAIL = re.compile(r"(?!\.)(?!.*\.\.)[a-z0-9_'+\-.]*[a-z0-9_+-]@([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}", re.IGNORECASE)
ADDRESSES = (
    "anna@example.com", "a.b+c@mail.example.co.uk", "o'neil_1-x@ya.ru", "иван@почта.рф", "a@xn--80a1acny.xn--p1ai",
    "gleb@example.test", "a@shop.local", "a@localhost", "a@x.invalid", "a@b", "a..b@mail.ru", ".a@mail.ru", "a.@mail.ru",
    "a@-mail.ru", "a@mail-.ru", "a@mail..ru", "a@mail.ru.", "a b@mail.ru", "a,b@mail.ru", "a@b@mail.ru", "a@mail.r", "a'@mail.ru", "a/b@mail.ru", "A.B@Mail.RU",
    "a@mail.123", "a@1.2.3.4", "mail.ru", "x" * 64 + "@mail.ru", "x" * 65 + "@mail.ru",
)


async def connect(name: str) -> asyncpg.Connection:
    return await asyncpg.connect(
        host=DB.host, port=DB.port, user=DB.user, password=DB.password.get_secret_value(), database=name
    )


def panel(without: str = "") -> PanelIndex:
    day = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    users = {"shortanna": (71, 20), "shortboris": (72, 9)}
    users.pop(without, None)
    return PanelIndex(
        by_short_uuid={name: number for name, (number, _) in users.items()},
        status={number: SubscriptionStatus.ACTIVE for number, _ in users.values()},
        expire_at={number: day + timedelta(days=days) for number, days in users.values()},
        url={number: f"https://sub.example.test/{name}" for name, (number, _) in users.items()},
    )


async def move(source: str, extra: str = "", accept: str = "", index: PanelIndex | None = None) -> asyncpg.Connection:
    admin = await connect("postgres")
    name = "remnashop_move_rehearsal"
    await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
    await admin.execute(f'CREATE DATABASE "{name}" TEMPLATE "{source}"')
    await admin.close()
    db = await connect(name)
    await db.execute("SET timezone = 'UTC'")
    await db.execute((HERE / "fixture-0064.sql").read_text() + extra)
    await db.execute(f"SET bridge.database = '{name}'; SET bridge.accept = '{accept}'")
    await db.execute((HERE / "bridge-0064.sql").read_text())
    engine = create_async_engine(DB.model_copy(update={"name": name}).dsn)
    await upgrade_legacy_schema(engine)
    result = await migrate(
        engine, panel_index=index or panel(), crypt_key=config.crypt_key.get_secret_value(),
        bot_owner_id=1000, original_revision="0046",
    )
    await engine.dispose()
    print(result.report.render())
    db.add_log_listener(lambda _, message: print("  ", message.message))
    await db.execute((HERE / "finish-1.2.sql").read_text())
    return db


async def refused(source: str, expected: str, **case: object) -> None:
    try:
        await move(source, **case)  # type: ignore[arg-type]
    except asyncpg.PostgresError as error:
        assert expected in str(error), f"expected {expected}, got: {error}"
        print(f"ok   refused: {expected}")
        return
    raise AssertionError(f"not refused: {expected}")


async def devices(db: asyncpg.Connection) -> None:
    target = config.model_copy(update={"database": DB.model_copy(update={"name": "remnashop_move_rehearsal"})})
    public, private = push.generate_vapid_keypair()
    other, _ = push.generate_vapid_keypair()
    lines = [f"WEB_PUSH_VAPID_PUBLIC_KEY={public}", f"WEB_PUSH_VAPID_PRIVATE_KEY='{private}'", "WEB_PUSH_VAPID_SUBJECT=mailto:shop@example.com"]
    assert push.fork_keys(lines) == (public, private)
    assert push.fork_keys([f"WEB_PUSH_VAPID_PUBLIC_KEY={other}", lines[1]]) is None, "halves of two pairs"
    assert push.fork_keys([]) is None
    assert await push.carry(target, lines, "shop.example.com") == ("carried", 1, 1)
    row = await db.fetchrow("SELECT * FROM notification_settings WHERE id = 1")
    assert row["vapid_public_key"] == public and row["vapid_contact"] == "mailto:shop@example.com"
    assert private not in row["vapid_private_key"], "stored in the clear"
    async with push.standalone_session(target) as session:
        found = await NotificationRepository(session).list_push_subscriptions(3, push.SessionAudience.CABINET)
        settings = await NotificationRepository(session).get_settings()
    assert [device.endpoint for device in found] == ["https://fcm.googleapis.com/fcm/send/boris"]
    assert settings.vapid_private_key.get_secret_value() == private
    # A second run must neither replace keys in use nor repeat the devices.
    assert await push.carry(target, [], "shop.example.com") == ("kept", 0, 0)
    await db.execute("DELETE FROM push_subscriptions; UPDATE notification_settings SET vapid_public_key = NULL, vapid_private_key = NULL")
    assert await push.carry(target, [], "shop.example.com") == ("new", 0, 2)
    assert await db.fetchval("SELECT vapid_contact FROM notification_settings") == "mailto:admin@shop.example.com"


async def main(source: str) -> None:
    db = await move(source)
    users = {row["id"]: row for row in await db.fetch("SELECT * FROM users")}
    assert users[2]["email"] == "anna@example.com" and users[2]["points"] == 15
    assert users[3]["email_canonical"] == "boris@example.com" and users[3]["purchase_discount"] == 5
    assert users[4]["email"] is None, "an unconfirmed address must not open a Telegram account"
    assert users[5]["email"] == "gleb@example.com"
    assert users[6]["is_blocked"]
    assert [users[n]["marketing_opt_out"] for n in (2, 3, 5)] == [False, True, False]
    credit = await db.fetchrow("SELECT paid, seconds FROM credit_segments WHERE subscription_id = 1")
    assert credit["paid"] == 300, f"the gift leaked into the buyer's credit: {credit}"
    gift = await db.fetchrow("SELECT * FROM transactions WHERE id = 3")
    assert gift["status"] == "PAID" and gift["plan_id"] is None and gift["final_price"] == 3000
    code = await db.fetchrow("SELECT * FROM promocodes WHERE code = 'GIFT-AAAA-BBBB-CCCC'")
    assert code["is_active"] and code["reward_plan_id"] == 1 and code["reward_duration_days"] == 365
    kept = await db.fetchrow("SELECT gift_buyer_id, gift_anonymous FROM remnashop_fork_archive.promocodes WHERE id = 1")
    assert kept["gift_buyer_id"] == 2 and kept["gift_anonymous"]
    # The bridge must judge an address as the shop's panel client and the panel do together.
    for address in ADDRESSES:
        try:
            EMAIL.validate_python(address)
            taken = PANEL_EMAIL.fullmatch(address) is not None
        except ValidationError:
            taken = False
        assert await db.fetchval("SELECT remnashop_fork_archive.usable($1)", address) == taken, (address, taken)
    # The bot keeps what the fork sold through, and still asks nobody for an e-mail.
    bot = {row["type"] for row in await db.fetch("SELECT type::text FROM payment_gateways WHERE is_active AND telegram_enabled")}
    assert bot == {"TELEGRAM_STARS", "YOOKASSA"}, bot
    assert await db.fetchval("SELECT cabinet_enabled FROM payment_gateways WHERE type = 'YOOKASSA'")
    shop = await db.fetchrow("SELECT max_active_subscriptions, payment_email FROM shop_settings")
    assert tuple(shop) == (3, "shop@example.test"), shop
    await devices(db)
    await db.close()
    print("ok   moved")
    db = await move(source, extra="UPDATE payment_gateways SET web_only = true, settings = settings::jsonb - 'customer' WHERE type = 'YOOKASSA';")
    assert not await db.fetchval("SELECT telegram_enabled FROM payment_gateways WHERE type = 'YOOKASSA'")
    assert await db.fetchval("SELECT count(*) FROM shop_settings") == 0
    await db.close()

    paid = ("UPDATE transactions SET fulfillment_status = 'MANUAL_REQUIRED', fulfillment_completed_at = NULL,"
            " fulfillment_last_error = 'X' WHERE id = 2;")
    await refused(source, "undelivered_payment: 1", extra=paid)
    db = await move(source, extra=paid, accept="undelivered_payment")
    assert await db.fetchval("SELECT count(*) FROM remnashop_fork_archive.findings") == 1
    await db.close()
    # One reviewed payment opens the way for itself alone.
    await (await move(source, extra=paid, accept="undelivered_payment:2")).close()
    await refused(source, "undelivered_payment: 1", extra=paid, accept="undelivered_payment:1")
    # The fork's own mark on payments made before its update 0049, and days waiting for a paid plan.
    old = paid.replace("'X' WHERE id = 2", "'LEGACY_COMPLETED_WITHOUT_PROOF' WHERE id IN (1, 2)")
    old += "UPDATE subscriptions SET expire_at = now() - interval '15 days' WHERE id = 2;"
    waits = ("UPDATE referral_rewards SET state = 'RETRY_WAITING', is_issued = false, issued_at = NULL, next_attempt_at = now(),"
             " source_transaction_id = 2, origin_referral_id = 1, level = 'FIRST', accrual_strategy_snapshot = 'ON_FIRST_PAYMENT',"
             " accrual_strategy = 'ON_FIRST_PAYMENT', reward_strategy = 'AMOUNT', config_value = 5;")
    db = await move(source, extra=old + waits)
    notes = [tuple(row) for row in await db.fetch("SELECT code, ref FROM remnashop_fork_archive.findings ORDER BY 1")]
    assert notes == [("old_payment", "transaction 2"), ("waiting_reward", "referral_reward 1")], notes
    assert await db.fetchval("SELECT bonus_days FROM users WHERE id = 2") == 5
    assert await db.fetchval("SELECT amount FROM referral_rewards WHERE id = 1 AND referrer_id = 2") == 5
    assert await db.fetchval("SELECT nextval(pg_get_serial_sequence('referral_rewards', 'id'))") == 2
    await db.close()
    unreached = "UPDATE referral_rewards SET state = 'MANUAL_REQUIRED', is_issued = false, issued_at = NULL, last_error = '%s';"
    db = await move(source, extra=unreached % "EXTRA_DAYS_AMBIGUOUS_CONNECTTIMEOUT")
    assert await db.fetchval("SELECT bonus_days FROM users WHERE id = 2") == 5
    await db.close()
    await refused(source, "owed_reward", extra=unreached % "EXTRA_DAYS_AMBIGUOUS_READTIMEOUT")
    # Plans remembered before November 2025 have no traffic reset rule.
    ancient = ("UPDATE subscriptions SET plan_snapshot = plan_snapshot - 'traffic_limit_strategy' - 'tag' - 'external_squad';"
               " UPDATE transactions SET plan_snapshot = plan_snapshot - 'traffic_limit_strategy';")
    db = await move(source, extra=ancient)
    rules = [row[0] for row in await db.fetch("SELECT plan_snapshot ->> 'traffic_limit_strategy' FROM subscriptions ORDER BY id")]
    assert rules == ["MONTH", "NO_RESET"], rules
    await db.close()
    await refused(source, "open_order", extra="UPDATE transactions SET created_at = now() WHERE id = 4;")
    await refused(source, "owed_reward", extra="UPDATE referral_rewards SET state = 'MANUAL_REQUIRED', is_issued = false, issued_at = NULL;")
    await refused(source, "shared_mailbox: 2", extra="UPDATE users SET email = 'g.leb@gmail.com' WHERE id = 5; UPDATE users SET email = 'gleb+x@googlemail.com' WHERE id = 3;")
    await refused(source, "unusable_email: 1", extra="UPDATE users SET email = 'gleb@shop.local' WHERE id = 5;")
    await refused(source, "gift_without_plan", extra="UPDATE promocodes SET plan_snapshot = plan_snapshot || '{\"id\": 99}' WHERE id = 1;")
    db = await move(source, extra="UPDATE users SET email = NULL, is_email_verified = false WHERE id = 3;")
    assert await db.fetchval("SELECT code FROM remnashop_fork_archive.findings") == "no_sign_in"
    await db.close()
    await refused(source, "live_subscription_lost", index=panel(without="shortboris"))
    await refused(source, "price_became_zero", extra="DELETE FROM plan_prices WHERE id = 1;")
    await refused(source, "not the stock 0046 structure", extra="ALTER TABLE users ADD COLUMN surprise integer;")
    print("ALL OK")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
