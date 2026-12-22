

# Appended to the pinned upstream email route tests; no SMTP or panel calls.
from app.modules.auth.repository import SessionRepository
from app.modules.subscriptions.repository import SubscriptionRepository
from tests.modules.subscriptions.factories import create_subscription


async def test_cleanpay_native_read_contract_on_one_otp_session(
    client: httpx.AsyncClient,
    email_dispatch: RecordingDispatch,
    uow: UnitOfWork,
    user_repository: UserRepository,
    subscription_repository: SubscriptionRepository,
    session_repository: SessionRepository,
) -> None:
    address = "cabinet-owner@example.com"
    async with uow:
        mine = await create_subscription(
            subscription_repository, user_repository, telegram_id=77051, remnawave_user_id=77051
        )
        other = await create_subscription(
            subscription_repository, user_repository, telegram_id=77052, remnawave_user_id=77052
        )
        await user_repository.set_email(mine.user_id, address)

    code = await _request_code(client, email_dispatch, address)
    signed_in = await client.post(_VERIFY_URL, json={"email": address, "code": code})
    assert signed_in.status_code == 200
    token = signed_in.json().get("access_token")
    assert isinstance(token, str) and bool(token), "native token did not issue"
    cookies = SESSION_COOKIES[SessionAudience.CABINET]
    csrf = signed_in.cookies.get(cookies.csrf)
    assert bool(csrf) and bool(signed_in.cookies.get(cookies.refresh)), "native cookie pair missing"
    replay = await client.post(_VERIFY_URL, json={"email": address, "code": code})
    assert replay.status_code == 401, "code must not start a second session"
    assert len(await session_repository.list_active_by_user(mine.user_id)) == 1

    headers = {"Authorization": f"Bearer {token}"}
    profile = await client.get(f"{API_V1}/users/me", headers=headers)
    assert profile.status_code == 200
    assert (profile.json()["id"], profile.json()["email"]) == (mine.user_id, address)

    subscriptions = await client.get(f"{API_V1}/subscriptions/me", headers=headers)
    assert subscriptions.status_code == 200
    result = subscriptions.json()
    assert result["total"] == 1 and len(result["items"]) == 1
    assert result["items"][0]["id"] == mine.id
    assert result["items"][0]["url"] == mine.url
    assert other.url not in subscriptions.text
    foreign = await client.get(f"{API_V1}/subscriptions/me/{other.id}/devices", headers=headers)
    assert foreign.status_code == 400
    assert foreign.json()["code"] == "TARGET_SUBSCRIPTION_NOT_OWNED"

    logout = await client.post(f"{API_V1}/auth/logout", headers={"X-Csrf-Token": csrf})
    assert logout.status_code == 204
    assert await session_repository.list_active_by_user(mine.user_id) == []
    after = await client.get(f"{API_V1}/subscriptions/me", headers=headers)
    assert after.status_code == 401, "revoked access must no longer read subscriptions"
    print("PASS one real RemnaShop OTP session: owner profile, one owned link, peer denied, logout revoked access")
