"""Carries the fork's mail, captcha and bot settings into RemnaShop 1.2 through its own API.

Runs inside the new shop's container. Standard input: the owner's login, the
password, what to carry (mail, captcha, bot), then KEY=value lines. Secrets are
never printed.
"""

import http.client
import json
import os
import sys
from typing import Any, Optional


def read_env(lines: list[str]) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in lines:
        name, separator, value = line.strip().partition("=")
        if not separator or name.startswith("#"):
            continue
        value = value.strip()
        if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[name] = value
    return values


def yes(value: Optional[str], default: bool = False) -> bool:
    return default if not value else value.lower() in {"1", "true", "yes", "on", "y", "t"}


def mail(env: dict[str, str], old: str, new: str) -> dict[str, Any]:
    """One SMTP profile of the fork; empty when it was off."""
    if not yes(env.get(f"{old}ENABLED")) or not env.get(f"{old}HOST"):
        return {}
    security = (
        "TLS"
        if yes(env.get(f"{old}USE_SSL"))
        else "STARTTLS"
        if yes(env.get(f"{old}USE_TLS"), True)
        else "NONE"
    )
    profile: dict[str, Any] = {
        "host": env[f"{old}HOST"],
        "port": int(env.get(f"{old}PORT") or 587),
        "security": security,
        "username": env.get(f"{old}USERNAME"),
        "password": env.get(f"{old}PASSWORD"),
        "from_address": env.get(f"{old}FROM_EMAIL"),
        "from_name": env.get(f"{old}FROM_NAME"),
    }
    return {f"{new}{key}": value for key, value in profile.items() if value}


def call(method: str, path: str, body: Any = None, token: str = "") -> tuple[int, Any]:
    connection = http.client.HTTPConnection(
        "127.0.0.1", int(os.environ.get("APP_PORT") or 5000), timeout=90
    )
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    connection.request(
        method, f"/api/v1{path}", None if body is None else json.dumps(body), headers
    )
    response = connection.getresponse()
    raw = response.read()
    try:
        return response.status, json.loads(raw or b"{}")
    except ValueError:
        return response.status, {}


def reason(answer: Any) -> str:
    errors = answer.get("errors") if isinstance(answer, dict) else None
    if isinstance(errors, list):
        # Only which field and why: the answer may quote the value itself.
        return "; ".join(
            f"{e.get('field') or e.get('loc') or ''} {e.get('message') or e.get('msg') or ''}".strip()
            for e in errors
            if isinstance(e, dict)
        )
    return str(answer.get("message") or answer.get("detail") or "") if isinstance(answer, dict) else ""


def main() -> int:
    login, password, wanted, *lines = sys.stdin.read().split("\n")
    env = read_env(lines)
    status, answer = call("POST", "/auth/login", {"login": login, "password": password})
    if status != 200:
        print("login refused" if status in {401, 422} else f"login failed ({status})")
        return 2
    token = answer["access_token"]
    failed = 0

    def save(name: str, method: str, path: str, body: Any = None) -> bool:
        nonlocal failed
        code, result = call(method, path, body, token)
        if code < 300:
            print(f"ok {name}")
            return True
        failed = 1
        print(f"failed {name} ({code}) {reason(result)}")
        return False

    parts = wanted.split(",")
    if "mail" in parts:
        profile = mail(env, "EMAIL_", "") | mail(env, "BULK_EMAIL_", "bulk_")
        if "host" not in profile:
            print("skipped mail")
        elif save("mail", "PATCH", "/settings/email", profile):
            save("test-letter", "POST", "/settings/email/actions/test")
    if "captcha" in parts:
        site, secret = env.get("TURNSTILE_SITE_KEY"), env.get("TURNSTILE_SECRET_KEY")
        if site and secret:
            save(
                "captcha",
                "PATCH",
                "/settings/cabinet-auth",
                {
                    "captcha_enabled": True,
                    "captcha_provider": "TURNSTILE",
                    "captcha_mode": "ALWAYS",
                    "captcha_site_key": site,
                    "captcha_secret_key": secret,
                },
            )
        else:
            print("skipped captcha")
    if "bot" in parts:
        if not env.get("BOT_TOKEN"):
            print("skipped bot")
        elif save("bot", "PATCH", "/settings/bot", {"token": env["BOT_TOKEN"]}):
            save("bot-restart", "POST", "/settings/bot/actions/restart")
    return failed


if __name__ == "__main__":
    sys.exit(main())
