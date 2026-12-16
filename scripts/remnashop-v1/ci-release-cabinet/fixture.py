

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
from decimal import Decimal
from dishka import Provider, Scope, provide
from remnapy import RemnawaveSDK
from tests.modules.subscriptions.test_device_usecases import _device
from tests.fakes.remnawave import _user_payload
from tests.modules.cabinet_auth.conftest import _EmailDispatchProvider
from app.core.enums import Currency, PurchaseType, SubscriptionStatus, TransactionStatus
from app.core.exceptions import ConflictError
from app.modules.plans.dto import PlanSquadsDto, UpdatePlanDto
from app.modules.subscriptions.dto import PlanSnapshot, PurchaseSubscriptionDto
from app.modules.transactions.dto import CheckTransactionPaymentDto, MarkOrderFulfilledDto, RefundTransactionDto
from app.modules.transactions.gateways.base import ProviderPayment
from app.modules.transactions.repository import TransactionRepository
from app.modules.transactions.usecases import MarkOrderFulfilledUseCase, RefundTransactionUseCase
from tests.fakes.dispatch import RecordingDispatch
from tests.fakes.events import RecordingEventPublisher
from tests.fakes.recurring import make_recurring_lifecycle
from tests.modules.subscriptions.test_rollback_purchase import _plan, purchase, service
from tests.modules.transactions.test_check_payment import _StubGateway, _use_case
from tests.modules.transactions.test_refund import _FakeFactory, _FakeYooKassaGateway



class _CabinetPanelFixture(Provider):
    scope = Scope.APP

    def __init__(self, sdk):
        super().__init__()
        self._sdk = sdk

    @provide
    def panel(self) -> RemnawaveSDK:
        return self._sdk


@pytest.fixture
async def container(session, config, remnawave_sdk, email_dispatch):
    # The cabinet client's scoped fixture reads 'container', not 'test_container'.
    cabinet_container = make_test_container(
        session, config, _EmailDispatchProvider(email_dispatch),
        _PaymentHttpProvider(), _CabinetPanelFixture(remnawave_sdk),
    )
    yield cabinet_container
    await cabinet_container.close()


@pytest.fixture
async def fixed_checkout_offer(session, plan_repository):
    await session.execute(text("SELECT setval(pg_get_serial_sequence('plans', 'id'), 77063, false)"))
    # Use the exact stock checkout fixture on both pinned targets.
    offer = await checkout_plan.__wrapped__(plan_repository)
    assert offer.id == 77063
    return offer



@pytest.fixture
def transaction_repository(session):
    # The upstream stock fixture is scoped to tests/modules/transactions.
    return TransactionRepository(session)


async def _verify_same_order_lifecycle(
    *, order_id, owner_id, plan_id, old_subscription, session, uow, user_repository,
    subscription_repository, transaction_repository, gateway_repository,
    settings_repository, redis, purchase, service, remnawave_store,
):
    buyer = await user_repository.find_by_id(owner_id)
    assert buyer is not None
    order = await transaction_repository.get_by_id(order_id)
    assert order.user_id == buyer.id and order.plan_id == plan_id
    assert order.status is TransactionStatus.PENDING and order.fulfilled_subscription_id is None
    assert order.purchase_type is PurchaseType.NEW and order.target_subscription_id is None
    assert order.final_price == Decimal("500.00") and order.currency is Currency.RUB
    assert order.external_payment_id and len(_YOOKASSA_REQUESTS) == 1

    payment = ProviderPayment(paid=True, amount=order.final_price, reference=order.idempotency_key,
        provider_payment_id=order.external_payment_id)
    dispatch, events = RecordingDispatch(), RecordingEventPublisher()
    checker = _use_case(_StubGateway(payment), session, transaction_repository, user_repository, uow, events, dispatch)
    action = CheckTransactionPaymentDto(transaction_id=order_id, client_ip="127.0.0.1")
    assert (await checker.system(action)).paid
    with pytest.raises(ConflictError) as repeat_check:
        await checker.system(action)
    assert repeat_check.value.code.name == "PAYMENT_ORDER_NOT_CHECKABLE"
    (message,) = dispatch.messages
    assert message["user_id"] == owner_id and message["idempotency_key"] == order.idempotency_key
    delivery = PurchaseSubscriptionDto(
        user_id=message["user_id"], plan_snapshot=PlanSnapshot.from_json(message["plan_snapshot"]),
        duration_days=message["duration_days"], price_paid=Decimal(message["price_paid"]),
        base_price=Decimal(message["base_price"]), currency=Currency(message["currency"]),
        purchase_type=PurchaseType(message["purchase_type"]), target_subscription_id=message["target_subscription_id"],
        idempotency_key=message["idempotency_key"], change_credit=Decimal(message["change_credit"]),
    )
    before_panel = set(remnawave_store)
    issued = await purchase(buyer, delivery)
    assert issued.user_id == owner_id and issued.id != old_subscription.id
    assert issued.plan_snapshot.plan_id == plan_id
    assert (await purchase(buyer, delivery)).id == issued.id
    assert set(remnawave_store) - before_panel == {issued.remnawave_user_id}

    recurring = make_recurring_lifecycle(session)
    await MarkOrderFulfilledUseCase(transaction_repository, uow, recurring).system(
        MarkOrderFulfilledDto(payment_key=order.idempotency_key, subscription_id=issued.id)
    )
    paid = await transaction_repository.get_by_id(order_id)
    assert paid.status is TransactionStatus.PAID and paid.fulfilled_subscription_id == issued.id
    print("PASS same cabinet order: simulated payment, one provision, one panel account despite retries")

    calls = []
    gateway = _FakeYooKassaGateway(calls)
    refund = RefundTransactionUseCase(transaction_repository, user_repository, gateway_repository,
        settings_repository, _FakeFactory(gateway), service, events, uow, redis, recurring)
    request = RefundTransactionDto(transaction_id=order_id, rollback_subscription=True, client_ip="127.0.0.1")
    assert not (await refund.system(request)).refund_pending
    with pytest.raises(ConflictError):
        await refund.system(request)
    assert gateway.refunded == [order_id] and calls == ["refund"]
    assert (await transaction_repository.get_by_id(order_id)).status is TransactionStatus.REFUNDED
    assert (await subscription_repository.get_by_id(issued.id)).status is SubscriptionStatus.DELETED
    assert set(remnawave_store) == before_panel
    original = await subscription_repository.get_by_id(old_subscription.id)
    assert original.status is old_subscription.status and original.expire_at == old_subscription.expire_at
    assert len(_YOOKASSA_REQUESTS) == 1
    print("PASS same cabinet order: one simulated refund and access revoke; old subscription unchanged")


async def test_cleanpay_release_image_owned_read(
    api_app: FastAPI,
    client: httpx.AsyncClient,
    email_dispatch: RecordingDispatch,
    uow: UnitOfWork,
    user_repository: UserRepository,
    subscription_repository: SubscriptionRepository,
    fixed_checkout_offer,
    plan_repository,
    gateway_repository,
    monkeypatch,
    session,
    transaction_repository,
    settings_repository,
    redis,
    purchase,
    service,
    remnawave_store,
    remnawave_hwid_store,
    remnawave_sdk,
) -> None:
    # Constructing the original client installs the stock fixture container on api_app.
    assert client is not None
    address = "cabinet-owner@example.com"
    await _enable_yookassa(gateway_repository)
    async with uow:
        alternative = await _plan(plan_repository, "cabinet-change-target")
        await plan_repository.update_squads(
            alternative.id, PlanSquadsDto(internal_squads=[uuid4()], external_squad=None)
        )
        alternative = await plan_repository.update(UpdatePlanDto(plan_id=alternative.id, is_active=True))
        assert alternative.id != fixed_checkout_offer.id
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
            subscription_repository, user_repository, telegram_id=77061, remnawave_user_id=77061,
            plan_id=fixed_checkout_offer.id, public_code=fixed_checkout_offer.public_code, price_paid=Decimal("100.00"),
        )
        other = await create_subscription(
            subscription_repository, user_repository, telegram_id=77062, remnawave_user_id=77062
        )
        await user_repository.set_email(mine.user_id, address)
        mine = await subscription_repository.set_url(mine.id, "https://subscription.ci.clean-pay.dev/sub/owner")
        other = await subscription_repository.set_url(other.id, "https://subscription.ci.clean-pay.dev/sub/peer")
    assert await api_app.state.dishka_container.get(RemnawaveSDK) is remnawave_sdk
    remnawave_store[mine.remnawave_user_id] = _user_payload(
        user_id=mine.remnawave_user_id, username="release-fixture-owner",
        expire_at=mine.expire_at, hwid_device_limit=1,
    )
    raw_hwid = "release-fixture-private-hwid"
    remnawave_hwid_store[mine.remnawave_user_id] = [
        _device(raw_hwid, mine.remnawave_user_id, platform="android", deviceModel="Fixture phone")
    ]
    panel_devices = await remnawave_sdk.hwid.get_hwid_user(mine.remnawave_user_id)
    assert [device.hwid for device in panel_devices.devices] == [raw_hwid]
    print("PASS fixture preflight: cabinet and seeded panel share one local SDK and device")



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
            devices_path = "/auth/v1/session/subscriptions/devices?subscription_id="
            own_devices = await cleanpay.post(devices_path + str(mine.id), headers=headers)
            assert own_devices.status_code == 200 and own_devices.headers["cache-control"] == "no-store"
            assert raw_hwid not in own_devices.text
            assert own_devices.json()["total"] == 1
            (own_device,) = own_devices.json()["items"]
            assert own_device["device_model"] == "Fixture phone" and "hwid" not in own_device
            assert (await cleanpay.post(devices_path + str(other.id), headers=headers)).status_code == 404

            catalog_path = "/auth/v1/session/catalog"
            quote_path = "/auth/v1/session/quote"
            catalog = await cleanpay.post(catalog_path, headers=headers)
            assert catalog.status_code == 200 and catalog.headers["cache-control"] == "no-store"
            (selected_plan,) = [row for row in catalog.json()["items"] if row["id"] == fixed_checkout_offer.id]
            (duration,) = [row for row in selected_plan["durations"] if row["days"] == 30]
            (rub,) = [row for row in duration["prices"] if row["currency"] == "RUB"]
            assert Decimal(rub["price"]) == Decimal("500.00")
            base_selection = {"plan_id": fixed_checkout_offer.id, "duration_days": 30, "currency": "RUB"}
            quote = await cleanpay.post(quote_path, headers=headers, json=base_selection)
            assert quote.status_code == 200 and quote.headers["cache-control"] == "no-store"
            assert quote.json()["currency"] == "RUB"
            assert Decimal(quote.json()["base_price"]) == Decimal("500.00")
            assert Decimal(quote.json()["final_price"]) == Decimal("500.00")
            unsupported = await cleanpay.post(quote_path, headers=headers, json={**base_selection, "duration_days": 31})
            assert unsupported.status_code == 404
            assert not _YOOKASSA_REQUESTS
            print("PASS release image: native catalog and 500 RUB quote, unsupported duration denied, no payment request")

            renewal_catalog = "/auth/v1/session/subscriptions/renewal-catalog"
            renewal_quote = "/auth/v1/session/subscriptions/quote"
            renewal_selection = {**base_selection, "renew_subscription_id": mine.id}
            listed_renewal = await cleanpay.post(renewal_catalog, headers=headers, json={"subscription_id": mine.id})
            assert listed_renewal.status_code == 200 and listed_renewal.headers["cache-control"] == "no-store"
            assert listed_renewal.json()["subscription_id"] == mine.id
            assert [row["id"] for row in listed_renewal.json()["items"]] == [fixed_checkout_offer.id]
            priced_renewal = await cleanpay.post(renewal_quote, headers=headers, json=renewal_selection)
            assert priced_renewal.status_code == 200 and priced_renewal.headers["cache-control"] == "no-store"
            assert priced_renewal.json()["currency"] == "RUB"
            assert Decimal(priced_renewal.json()["final_price"]) == Decimal("500.00")
            assert (await cleanpay.post(renewal_catalog, headers=headers, json={"subscription_id": other.id})).status_code == 404
            foreign_renewal = {**renewal_selection, "renew_subscription_id": other.id}
            assert (await cleanpay.post(renewal_quote, headers=headers, json=foreign_renewal)).status_code == 404
            after_renewal_quote = await subscription_repository.get_by_id(mine.id)
            assert after_renewal_quote.expire_at == mine.expire_at and after_renewal_quote.status is mine.status
            assert not _YOOKASSA_REQUESTS
            print("PASS release image: owned renewal availability and 500 RUB quote, foreign denied, no payment or extension")

            change_quote = "/auth/v1/session/subscriptions/change-quote"
            change_selection = {**base_selection, "plan_id": alternative.id, "change_subscription_id": mine.id}
            changed_price = await cleanpay.post(change_quote, headers=headers, json=change_selection)
            assert changed_price.status_code == 200 and changed_price.headers["cache-control"] == "no-store"
            assert changed_price.json()["currency"] == "RUB"
            assert Decimal(changed_price.json()["base_price"]) == Decimal("300.00")
            assert Decimal(changed_price.json()["final_price"]) == Decimal("300.00")
            assert Decimal(changed_price.json()["change_credit"]) == Decimal("0")
            assert changed_price.json()["change_credit_days"] > 0
            same_plan = {**change_selection, "plan_id": fixed_checkout_offer.id}
            assert (await cleanpay.post(change_quote, headers=headers, json=same_plan)).status_code == 404
            foreign_change = {**change_selection, "change_subscription_id": other.id}
            assert (await cleanpay.post(change_quote, headers=headers, json=foreign_change)).status_code == 404
            after_change_quote = await subscription_repository.get_by_id(mine.id)
            assert after_change_quote.expire_at == mine.expire_at
            assert after_change_quote.plan_snapshot.plan_id == fixed_checkout_offer.id
            assert not _YOOKASSA_REQUESTS
            print("PASS release image: change quote 300 RUB and positive carry-over days, same/foreign denied, no payment or change")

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
            await _verify_same_order_lifecycle(
                order_id=made.json()["order_id"], owner_id=mine.user_id, plan_id=fixed_checkout_offer.id,
                old_subscription=mine, session=session, uow=uow, user_repository=user_repository,
                subscription_repository=subscription_repository, transaction_repository=transaction_repository,
                gateway_repository=gateway_repository, settings_repository=settings_repository, redis=redis,
                purchase=purchase, service=service, remnawave_store=remnawave_store,
            )
            assert (await cleanpay.delete("/auth/v1/session", headers=headers)).status_code == 204
            assert (await cleanpay.post(path, headers=headers, json=request_body)).status_code == 401
            assert (await cleanpay.post(catalog_path, headers=headers)).status_code == 401
            assert (await cleanpay.post(quote_path, headers=headers, json=base_selection)).status_code == 401
            print("PASS release image: revoked session denied for catalog and quote")
            assert (await cleanpay.post(renewal_catalog, headers=headers, json={"subscription_id": mine.id})).status_code == 401
            assert (await cleanpay.post(renewal_quote, headers=headers, json=renewal_selection)).status_code == 401
            print("PASS release image: revoked session denied for renewal catalog and quote")
            assert (await cleanpay.post(change_quote, headers=headers, json=change_selection)).status_code == 401
            print("PASS release image: revoked session denied for change quote")
            assert (await cleanpay.post(devices_path + str(mine.id), headers=headers)).status_code == 401
            assert [entry["hwid"] for entry in remnawave_hwid_store[mine.remnawave_user_id]] == [raw_hwid]
            print("PASS release image: one owned device, raw HWID hidden, peer and revoked session denied")

            assert len(_YOOKASSA_REQUESTS) == 1
            assert (await cleanpay.post("/auth/v1/session/subscriptions", headers=headers)).status_code == 401
    finally:
        server.should_exit = True
        await asyncio.wait_for(serve, timeout=10)
    print("PASS release image: OTP, owned subscription, checkout button, one simulated order, replay after restart, revoked session")
