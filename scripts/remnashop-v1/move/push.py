"""Gives RemnaShop 1.2 the push keys and devices of the fork, or new keys if there were none.

Runs in the new shop's image before its services start. Standard input: the fork's
WEB_PUSH_VAPID_* lines. RemnaShop delivers only to a device whose session is alive,
and sessions do not move, so each device gets one that nobody can sign in with: its
token was never issued. Signing in on the device replaces it. Keys are never printed.
"""

import asyncio
import hashlib
import secrets
import sys
from base64 import urlsafe_b64decode, urlsafe_b64encode
from datetime import datetime, timedelta, timezone
from typing import Optional

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from sqlalchemy import text

from app.core.config import AppConfig
from app.core.db.models import NotificationSettings
from app.core.db.models.push_subscription import PushSubscription
from app.core.db.models.user_session import UserSession
from app.core.db.singleton import get_or_create_singleton
from app.core.db.standalone import standalone_session
from app.core.enums import SessionAudience
from app.core.exceptions import ValidationError
from app.modules.notifications.usecases.subscribe_push import _assert_push_service
from app.modules.notifications.vapid import generate_vapid_keypair

# Long enough for a customer who only reads notifications to open the cabinet once.
SESSION_DAYS = 90


def fork_keys(lines: list[str]) -> Optional[tuple[str, str]]:
    """The fork's pair, or None when it is absent or its halves do not belong together."""
    env = {}
    for line in lines:
        name, _, value = line.strip().partition("=")
        env[name] = value.strip().strip("\"'")
    public, private = env.get("WEB_PUSH_VAPID_PUBLIC_KEY"), env.get("WEB_PUSH_VAPID_PRIVATE_KEY")
    if not public or not private:
        return None
    try:
        raw = urlsafe_b64decode(private + "=" * (-len(private) % 4))
        point = ec.derive_private_key(int.from_bytes(raw, "big"), ec.SECP256R1()).public_key()
    except ValueError:
        return None
    if len(raw) != 32:
        return None
    derived = urlsafe_b64encode(point.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint))
    public = public.rstrip("=")
    return (public, private.rstrip("=")) if derived.rstrip(b"=").decode() == public else None


def contact(lines: list[str], domain: str) -> str:
    for line in lines:
        name, _, value = line.strip().partition("=")
        value = value.strip().strip("\"'").removeprefix("mailto:")
        if name == "WEB_PUSH_VAPID_SUBJECT" and "@" in value:
            return f"mailto:{value}"
    return f"mailto:admin@{domain}"


async def carry(config: AppConfig, lines: list[str], domain: str) -> tuple[str, int, int]:
    """What happened to the keys, devices carried, devices left behind."""
    async with standalone_session(config) as session, session.begin():
        settings = await get_or_create_singleton(session, NotificationSettings)
        if settings.vapid_private_key is not None:
            return "kept", 0, 0
        keys = fork_keys(lines)
        settings.vapid_public_key, settings.vapid_private_key = keys or generate_vapid_keypair()
        settings.vapid_contact = contact(lines, domain)
        devices = (
            await session.execute(
                text(
                    "SELECT o.*, u.id AS owner FROM remnashop_fork_archive.web_push_subscriptions o"
                    " LEFT JOIN public.users u ON u.id = o.user_id ORDER BY o.id"
                )
            )
        ).mappings().all()
        if keys is None:
            # A browser accepts only messages signed with the key it subscribed to.
            return "new", 0, len(devices)
        now = datetime.now(timezone.utc)
        carried = 0
        for device in devices:
            try:
                _assert_push_service(device["endpoint"])
            except ValidationError:
                continue
            if device["owner"] is None:
                continue
            agent = (device["user_agent"] or "")[:255] or None
            row = UserSession(
                user_id=device["owner"],
                refresh_token_hash=hashlib.sha256(secrets.token_bytes(32)).hexdigest(),
                ip_address="0.0.0.0",  # noqa: S104  an unknown address, nothing listens on it
                user_agent=agent,
                last_used_at=now,
                expires_at=now + timedelta(days=SESSION_DAYS),
                audience=SessionAudience.CABINET,
            )
            session.add(row)
            await session.flush()
            session.add(
                PushSubscription(
                    user_id=device["owner"], session_id=row.id, endpoint=device["endpoint"],
                    p256dh=device["p256dh"], auth=device["auth"], user_agent=agent,
                )
            )
            carried += 1
        return "carried", carried, len(devices) - carried


if __name__ == "__main__":
    config = AppConfig.get()
    outcome, moved, left = asyncio.run(carry(config, sys.stdin.read().split("\n"), sys.argv[1]))
    print(f"push keys: {outcome}, devices carried: {moved}, left: {left}")
