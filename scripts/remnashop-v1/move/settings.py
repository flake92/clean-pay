"""Carries the fork's shop, mail, captcha and bot settings into RemnaShop 1.2 through its own API.

Runs inside the new shop's container. Standard input: the owner's login, the
password, what to carry (shop, mail, captcha, bot), then KEY=value lines. Secrets are
never printed. OLD_SHOP holds the fork's menu and backup settings as JSON.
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


# The bot's texts live under keys; these are the ones this program owns, so a repeat replaces them.
BUTTON_KEY = "msg-dialog-custom-fork-"
PLACEHOLDER = "btn-test"


def menu_buttons(old: list[dict[str, Any]], first_row: int) -> tuple[list[dict[str, Any]], dict[str, str], list[str]]:
    """The fork's own menu buttons for 1.2, their labels, and the labels of those it cannot hold."""
    buttons: list[dict[str, Any]] = []
    labels: dict[str, str] = {}
    left: list[str] = []
    for item in sorted(old, key=lambda value: value.get("index") or 0):
        label = str(item.get("text") or "").strip()
        active = bool(item.get("is_active"))
        if not label or label == PLACEHOLDER:
            continue
        url = str(item.get("payload") or "").strip()
        # A brace is markup in 1.2's texts and a variable in its links.
        if item.get("type") not in {"URL", "WEB_APP"} or not url or "{" in label + url or "}" in label + url:
            if active:
                left.append(label)
            continue
        role = item.get("required_role") or 1
        key = f"{BUTTON_KEY}{len(buttons) + 1}"
        color = str(item.get("color") or "").lower()
        labels[key] = label
        buttons.append({
            "row": first_row + len(buttons),
            "column": 0,
            "text_key": key,
            "link_type": item["type"].lower(),
            "url_value": url,
            "style": color if color in {"primary", "success", "danger"} else None,
            "visibility_condition": None if role <= 1 else "is_owner" if role >= 5 else "is_staff",
            # 1.2 cannot show a button to subscribers only; showing it to everybody is not ours to decide.
            "is_hidden": not active or bool(item.get("subscribers_only")),
        })
        if active and item.get("subscribers_only"):
            left.append(label)
    return buttons, labels, left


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

    def shop() -> None:
        try:
            old = json.loads(env.get("OLD_SHOP") or "{}")
        except ValueError:
            old = {}
        support = {"support_telegram": env.get("BOT_SUPPORT_USERNAME"), "timezone": env.get("SHOP_TIMEZONE")}
        for key, value in support.items():
            # One at a time: a refused one must not take the other with it.
            if value:
                save(key.replace("_", "-"), "PATCH", "/settings/shop", {key: value})
        backup = old.get("backup") or {}
        if backup.get("enabled"):
            save("backup", "PATCH", "/backups/settings", {
                "enabled": True,
                "interval_hours": min(max(int(backup.get("interval_hours") or 24), 1), 8760),
                "max_files": min(max(int(backup.get("max_files") or 7), 1), 365),
            })
        code, answer = call("GET", "/dialogs/windows", None, token)
        window = next((w for w in answer.get("items", []) if w.get("key") == "menu.main"), None) if code == 200 else None
        if window is None:
            menu_buttons_failed(code)
            return
        fields = ("row", "column", "text_key", "link_type", "style", "visibility_condition",
                  "action_key", "target_window_key", "url_value", "is_hidden")
        kept = [{f: b.get(f) for f in fields} for b in window["buttons"] if not b["text_key"].startswith(BUTTON_KEY)]
        added, labels, left = menu_buttons((old.get("menu") or {}).get("buttons") or [], max((b["row"] for b in kept), default=-1) + 1)
        for label in left:
            print(f"left button {label}")
        if not added:
            return
        code, locales = call("GET", "/settings/locales", None, token)
        if code != 200:
            menu_buttons_failed(code)
            return
        # Hidden until every label is in place: a new button starts as the word "Button".
        waiting = [{**b, "is_hidden": True} for b in added]
        path = "/dialogs/windows/menu.main/buttons"
        if not save("buttons", "PUT", path, {"buttons": kept + waiting}):
            return
        for locale in locales["active"]:
            for key, label in labels.items():
                if not save(f"label {key[len(BUTTON_KEY):]} {locale}", "PUT", f"/dialogs/text/{locale}/{key}", {"value": label}):
                    return
        save("buttons-shown", "PUT", path, {"buttons": kept + added})

    def menu_buttons_failed(code: int) -> None:
        nonlocal failed
        failed = 1
        print(f"failed buttons ({code})")

    parts = wanted.split(",")
    if "shop" in parts:
        shop()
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
