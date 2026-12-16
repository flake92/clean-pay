

# Appended only to the pinned stock OTP fixtures.
import asyncio
import os

import uvicorn
from fastapi import FastAPI
from app.modules.subscriptions.repository import SubscriptionRepository
from tests.modules.subscriptions.factories import create_subscription


async def test_cleanpay_release_image_owned_read(
    api_app: FastAPI,
    client: httpx.AsyncClient,
    email_dispatch: RecordingDispatch,
    uow: UnitOfWork,
    user_repository: UserRepository,
    subscription_repository: SubscriptionRepository,
) -> None:
    # Constructing the original client installs the stock fixture container on api_app.
    assert client is not None
    address = "cabinet-owner@example.com"
    async with uow:
        mine = await create_subscription(
            subscription_repository, user_repository, telegram_id=77061, remnawave_user_id=77061
        )
        other = await create_subscription(
            subscription_repository, user_repository, telegram_id=77062, remnawave_user_id=77062
        )
        await user_repository.set_email(mine.user_id, address)
        mine = await subscription_repository.set_url(mine.id, "https://subscription.ci.clean-pay.dev/sub/owner")
        other = await subscription_repository.set_url(other.id, "https://subscription.ci.clean-pay.dev/sub/peer")

    server = uvicorn.Server(uvicorn.Config(
        api_app, host=os.environ["CLEANPAY_TLS_BIND"], port=8443,
        ssl_certfile=os.environ["CLEANPAY_TLS_CERT"], ssl_keyfile=os.environ["CLEANPAY_TLS_KEY"],
        lifespan="off", access_log=False, log_level="warning",
    ))
    serve = asyncio.create_task(server.serve())
    try:
        for _ in range(100):
            if server.started:
                break
            if serve.done():
                await serve
                raise AssertionError("isolated TLS upstream stopped before startup")
            await asyncio.sleep(0.05)
        else:
            raise AssertionError("isolated TLS upstream startup timed out")

        origin = "https://pay.ci.clean-pay.dev"
        async with httpx.AsyncClient(
            base_url=os.environ["CLEANPAY_TEST_APP"], follow_redirects=False, timeout=25,
            headers={"Origin": origin, "Sec-Fetch-Site": "same-origin"},
        ) as cleanpay:
            preview = await cleanpay.get("/login?native=email")
            assert preview.status_code == 200 and "Запросить код" in preview.text

            attempt = await cleanpay.post("/auth/v1/email/request-code", json={"email": address})
            assert attempt.status_code == 204
            assert len(email_dispatch.messages) == 1
            attempt_name = "__Host-cleanpay-v1-attempt"
            attempt_cookie = attempt.cookies.get(attempt_name)
            assert bool(attempt_cookie), "cleanpay attempt cookie missing"
            attributes = next(h for h in attempt.headers.get_list("set-cookie")
                              if h.startswith(attempt_name + "=")).lower()
            assert all(attr in attributes for attr in ("secure", "httponly", "samesite=strict", "path=/"))
            code = _code_of(email_dispatch)

            issued = await cleanpay.post("/auth/v1/email/verify", json={"code": code},
                                         headers={"Cookie": f"{attempt_name}={attempt_cookie}"})
            assert issued.status_code == 204 and not issued.content
            name = "__Host-cleanpay-v1-session"
            opaque = issued.cookies.get(name)
            assert bool(opaque) and len(opaque) == 64, "cleanpay opaque cookie missing"
            attributes = next(h for h in issued.headers.get_list("set-cookie")
                              if h.startswith(name + "=")).lower()
            assert all(attr in attributes for attr in ("secure", "httponly", "samesite=strict", "path=/"))
            headers = {"Cookie": f"{name}={opaque}"}
            cabinet = await cleanpay.get("/cabinet?native=connect", headers=headers)
            assert cabinet.status_code == 200 and "Тестовый режим подключения подписки" in cabinet.text

            profile = await cleanpay.post("/auth/v1/session", headers=headers)
            assert profile.status_code == 200
            assert profile.json() == {"id": mine.user_id, "email": address}
            owned = await cleanpay.post("/auth/v1/session/subscriptions", headers=headers)
            assert owned.status_code == 200
            assert [item["id"] for item in owned.json()["items"]] == [mine.id]
            assert other.url not in owned.text
            connect = "/auth/v1/session/subscriptions/connect?subscription_id="
            link = await cleanpay.post(connect + str(mine.id), headers=headers)
            assert link.status_code == 200 and link.json() == {"url": mine.url}
            assert (await cleanpay.post(connect + str(other.id), headers=headers)).status_code == 404
            assert (await cleanpay.post("/auth/v1/session/catalog", headers=headers)).status_code == 404

            assert (await cleanpay.delete("/auth/v1/session", headers=headers)).status_code == 204
            assert (await cleanpay.post("/auth/v1/session/subscriptions", headers=headers)).status_code == 401
    finally:
        server.should_exit = True
        await asyncio.wait_for(serve, timeout=10)
    print("PASS release image: OTP, owned subscription/link, writes closed, session revoked")
