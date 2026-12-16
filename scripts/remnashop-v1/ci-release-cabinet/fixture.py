

# Appended only to the pinned stock OTP fixtures.
import asyncio
import os

import uvicorn
from fastapi import FastAPI
from app.modules.subscriptions.repository import SubscriptionRepository
from tests.modules.subscriptions.factories import create_subscription
from sqlalchemy import text
from tests.modules.transactions.test_public_router import (
    _PaymentHttpProvider,
    _YOOKASSA_REQUESTS,
    _enable_yookassa,
    _yookassa_payment_created,
    make_test_container,
    plan as checkout_plan,
)
from uuid import uuid4


@pytest.fixture
async def test_container(session, config):
    # All payment requests terminate inside stock RemnaShop's local mock transport.
    container = make_test_container(session, config, _PaymentHttpProvider())
    yield container
    await container.close()


@pytest.fixture
async def fixed_checkout_offer(session, plan_repository):
    await session.execute(text("SELECT setval(pg_get_serial_sequence('plans', 'id'), 77063, false)"))
    # Use the exact stock checkout fixture on both pinned targets.
    offer = await checkout_plan.__wrapped__(plan_repository)
    assert offer.id == 77063
    return offer



async def test_cleanpay_release_image_owned_read(
    api_app: FastAPI,
    client: httpx.AsyncClient,
    email_dispatch: RecordingDispatch,
    uow: UnitOfWork,
    user_repository: UserRepository,
    subscription_repository: SubscriptionRepository,
    fixed_checkout_offer,
    gateway_repository,
    monkeypatch,
) -> None:
    # Constructing the original client installs the stock fixture container on api_app.
    assert client is not None
    address = "cabinet-owner@example.com"
    await _enable_yookassa(gateway_repository)
    _YOOKASSA_REQUESTS.clear()
    actual_transport = httpx.AsyncHTTPTransport.handle_async_request
    local_cleanpay_origin = httpx.URL(os.environ["CLEANPAY_TEST_APP"])

    async def isolated_transport(transport, request):
        if request.method == "POST" and request.url == httpx.URL("https://api.yookassa.ru/v3/payments"):
            await request.aread()
            return _yookassa_payment_created(request)
        if (request.url.scheme, request.url.host, request.url.port) == (
            local_cleanpay_origin.scheme, local_cleanpay_origin.host, local_cleanpay_origin.port,
        ):
            return await actual_transport(transport, request)
        raise AssertionError("Unexpected external HTTP attempt in isolated cabinet fixture")

    # The uvicorn app can instantiate a different HTTP client than the stock
    # pytest client; intercept its actual HTTP transport as well as DI's mock.
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", isolated_transport)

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

            assert "Оформить тестовый заказ" in cabinet.text
            path = "/cabinet/checkout/rehearsal"
            request_body = {
                "operation_id": str(uuid4()), "plan_id": fixed_checkout_offer.id,
                "duration_days": 30, "approved_price_minor": 50000,
            }
            stale = await cleanpay.post(path, headers=headers, json={**request_body, "approved_price_minor": 49999})
            assert stale.status_code == 409 and stale.json() == {"outcome": "price_changed"}
            assert not _YOOKASSA_REQUESTS

            made = await cleanpay.post(path, headers=headers, json=request_body)
            assert made.status_code == 201
            assert set(made.json()) == {"outcome", "order_id"} and made.json()["outcome"] == "order_confirmed"
            assert len(_YOOKASSA_REQUESTS) == 1

            restart = await asyncio.create_subprocess_exec(
                "docker", "restart", os.environ["CLEAN_PAY_CABINET_TEST_CONTAINER"],
                stdout=asyncio.subprocess.DEVNULL,
            )
            assert await asyncio.wait_for(restart.wait(), timeout=25) == 0
            for _ in range(60):
                try:
                    health = await cleanpay.get("/api/health/liveness", timeout=1)
                    if health.status_code == 200:
                        break
                except httpx.TransportError:
                    pass
                await asyncio.sleep(0.25)
            else:
                raise AssertionError("release process failed health check after restart")
            repeat = await cleanpay.post(path, headers=headers, json=request_body)
            assert repeat.status_code == 200 and repeat.json() == made.json()
            assert len(_YOOKASSA_REQUESTS) == 1
            assert (await cleanpay.delete("/auth/v1/session", headers=headers)).status_code == 204
            assert (await cleanpay.post(path, headers=headers, json=request_body)).status_code == 401
            assert len(_YOOKASSA_REQUESTS) == 1
            assert (await cleanpay.post("/auth/v1/session/subscriptions", headers=headers)).status_code == 401
    finally:
        server.should_exit = True
        await asyncio.wait_for(serve, timeout=10)
    print("PASS release image: OTP, owned subscription, checkout button, one simulated order, replay after restart, revoked session")
