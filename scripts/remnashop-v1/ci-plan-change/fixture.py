

# Appended only to the pinned upstream checkout fixture on disposable CI runners.
import asyncio
import os
from remnapy import RemnawaveSDK
from sqlalchemy import select, text
from app.core.db.models import User
from app.core.enums import PurchaseType, TransactionStatus
from app.core.exceptions import ConflictError
from app.modules.subscriptions.credit_segment_repository import CreditSegmentRepository
from app.modules.subscriptions.dto import PurchaseSubscriptionDto
from app.modules.transactions.dto import CheckTransactionPaymentDto, MarkOrderFulfilledDto, RefundTransactionDto
from app.modules.transactions.gateways.base import ProviderPayment
from app.modules.transactions.usecases import MarkOrderFulfilledUseCase, RefundTransactionUseCase
from tests.fakes.dispatch import RecordingDispatch
from tests.fakes.events import RecordingEventPublisher
from tests.fakes.recurring import make_recurring_lifecycle
from tests.modules.subscriptions.test_rollback_purchase import _buy, _plan, purchase, service
from tests.modules.transactions.test_check_payment import _StubGateway, _use_case
from tests.modules.transactions.test_refund import _FakeFactory, _FakeYooKassaGateway


class _SameSyntheticPanel(Provider):
    scope = Scope.APP

    def __init__(self, sdk: RemnawaveSDK) -> None:
        super().__init__()
        self._sdk = sdk

    @provide
    def panel(self) -> RemnawaveSDK:
        return self._sdk


@pytest.fixture
async def test_container(session: AsyncSession, config: AppConfig, remnawave_sdk: RemnawaveSDK) -> AsyncIterator[AsyncContainer]:
    container = make_test_container(session, config, _PaymentHttpProvider(), _SameSyntheticPanel(remnawave_sdk))
    yield container
    await container.close()


async def _cleanpay_change(client, headers, payload, mode, trace):
    child = await asyncio.create_subprocess_exec(
        os.environ["CLEANPAY_TEST_NODE"], os.environ["CLEANPAY_TEST_BRIDGE"], mode,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        env={**os.environ, "NODE_ENV": "test"},
    )
    assert child.stdin is not None and child.stdout is not None

    async def send(value):
        child.stdin.write((json.dumps(value) + "\n").encode())
        await child.stdin.drain()

    allowed = {
        ("GET", f"{API_V1}/subscriptions/me"), ("GET", f"{API_V1}/plans/catalog"),
        ("GET", f"{API_V1}/checkout/methods"), ("POST", f"{API_V1}/checkout/quote"),
        ("POST", f"{API_V1}/checkout"),
    }
    try:
        await send({**payload, "accessToken": headers["Authorization"].split(" ", 1)[1]})
        while True:
            line = await asyncio.wait_for(child.stdout.readline(), 12)
            assert line, "CleanPay fixture bridge exited before completion"
            msg = json.loads(line)
            if msg["kind"] == "result":
                child.stdin.close()
                assert await asyncio.wait_for(child.wait(), 10) == 0
                return msg
            path, method = msg["path"], msg["method"]
            assert len(trace) < 7
            assert (method, path) in allowed or (
                method == "GET" and path.startswith(f"{API_V1}/transactions/me/")
                and path.rsplit("/", 1)[1].isdigit()
            )
            trace.append((method, path))
            body = msg.get("body")
            rh = {**headers, **({"Content-Type": "application/json"} if body is not None else {})}
            response = await client.request(method, path, headers=rh, content=body)
            await send({"status": response.status_code, "body": response.text})
    finally:
        if child.returncode is None:
            child.kill()
            await child.wait()


async def test_cleanpay_changes_owned_plan_rub_then_restores_original(
    client, plan, gateway_repository, user_repository, session_repository, uow, config,
    session, transaction_repository, subscription_repository, purchase, service, remnawave_store,
    redis, settings_repository, plan_repository,
):
    await _enable_yookassa(gateway_repository)
    owner = await _customer_headers(
        user_repository, session_repository, uow, config, "change-buyer", SessionAudience.CABINET
    )
    peer = await _customer_headers(
        user_repository, session_repository, uow, config, "change-peer", SessionAudience.CABINET
    )
    buyer_id = await session.scalar(select(User.id).where(User.name == "change-buyer"))
    assert isinstance(buyer_id, int)
    buyer = await user_repository.find_by_id(buyer_id)
    assert buyer is not None
    original_plan = await _plan(plan_repository, "github-change-original", 2)
    original = await _buy(purchase, buyer, original_plan, PurchaseType.NEW)
    panel_id = original.remnawave_user_id
    before_panel = remnawave_store[panel_id].copy()
    assert before_panel["hwidDeviceLimit"] == 2 and original.plan_snapshot.plan_id != plan.id
    quote_response = await client.post(f"{API_V1}/checkout/quote", json={
        "plan_id": plan.id, "duration_days": 30, "currency": "RUB",
        "gateway_type": "YOOKASSA", "change_subscription_id": original.id,
    }, headers=owner)
    assert quote_response.status_code == 200
    quote = quote_response.json()
    amount = Decimal(quote["final_price"])
    credit_days = quote["change_credit_days"]
    assert Decimal(quote["change_credit"]) == 0 and credit_days > 0
    assert amount > 0 and amount * 100 == int(amount * 100)

    _YOOKASSA_REQUESTS.clear()
    payload = {"accountId":buyer_id, "planId":plan.id, "priceMinor":int(amount*100), "subscriptionId":original.id}
    trace = []
    first = await _cleanpay_change(client, owner, payload, "first", trace)
    repeat = await _cleanpay_change(client, owner, payload, "repeat", trace)
    assert (first["status"], repeat["status"]) == (201, 200), (first, repeat, trace)
    assert first["dispatchCount"] == 1 and repeat["dispatchCount"] == 0
    assert first["body"] == repeat["body"]
    order_id = first["body"]["order_id"]
    assert trace == [
        ("GET",f"{API_V1}/subscriptions/me"), ("GET",f"{API_V1}/plans/catalog"),
        ("GET",f"{API_V1}/checkout/methods"), ("POST",f"{API_V1}/checkout/quote"),
        ("POST",f"{API_V1}/checkout"), ("GET",f"{API_V1}/transactions/me/{order_id}"),
        ("GET",f"{API_V1}/subscriptions/me"),
    ]
    assert len(_YOOKASSA_REQUESTS) == 1
    rows = (await session.execute(text("SELECT state, order_id FROM cleanpay_native_change_rehearsal.dispatch"))).all()
    assert rows == [("ORDER_CONFIRMED",order_id)]
    status_path = f"{API_V1}/transactions/me/{order_id}"
    assert (await client.get(status_path, headers=peer)).status_code == 404
    order = await transaction_repository.get_by_id(order_id)
    assert order.user_id == buyer_id and order.status is TransactionStatus.PENDING
    assert order.final_price == amount and order.currency is Currency.RUB
    assert order.purchase_type is PurchaseType.CHANGE and order.target_subscription_id == original.id
    assert order.plan_id == plan.id and order.change_credit == 0 and order.external_payment_id and not order.is_test

    payment = ProviderPayment(paid=True, amount=amount, reference=order.idempotency_key,
        provider_payment_id=order.external_payment_id)
    dispatch, events = RecordingDispatch(), RecordingEventPublisher()
    checker = _use_case(_StubGateway(payment), session, transaction_repository, user_repository, uow, events, dispatch)
    action = CheckTransactionPaymentDto(transaction_id=order_id, client_ip="127.0.0.1")
    assert (await checker.system(action)).paid
    with pytest.raises(ConflictError) as repeat_check:
        await checker.system(action)
    assert repeat_check.value.code.name == "PAYMENT_ORDER_NOT_CHECKABLE"
    (message,) = dispatch.messages
    assert message["idempotency_key"] == order.idempotency_key
    delivery = PurchaseSubscriptionDto(
        user_id=message["user_id"], plan_snapshot=PlanSnapshot.from_json(message["plan_snapshot"]),
        duration_days=message["duration_days"], price_paid=Decimal(message["price_paid"]),
        base_price=Decimal(message["base_price"]), currency=Currency(message["currency"]),
        purchase_type=PurchaseType(message["purchase_type"]), target_subscription_id=message["target_subscription_id"],
        idempotency_key=message["idempotency_key"], change_credit=Decimal(message["change_credit"]),
    )
    issued = await purchase(buyer, delivery)
    assert (await purchase(buyer, delivery)).id == issued.id
    assert issued.id != original.id and issued.remnawave_user_id == panel_id
    assert issued.plan_snapshot.plan_id == plan.id and len(remnawave_store) == 1
    assert (await subscription_repository.get_by_id(original.id)).status is SubscriptionStatus.DELETED
    assert remnawave_store[panel_id]["hwidDeviceLimit"] == 3
    segments = await CreditSegmentRepository(session).list_for(issued.id)
    (carried,) = [entry for entry in segments if entry.payment_key is None]
    assert carried.paid > 0 and carried.seconds == credit_days * 86400
    recurring = make_recurring_lifecycle(session)
    await MarkOrderFulfilledUseCase(transaction_repository, uow, recurring).system(
        MarkOrderFulfilledDto(payment_key=order.idempotency_key, subscription_id=issued.id)
    )
    assert (await transaction_repository.get_by_id(order_id)).fulfilled_subscription_id == issued.id
    assert (await client.get(status_path, headers=owner)).json()["status"] == "PAID"

    calls: list[str] = []
    gateway = _FakeYooKassaGateway(calls)
    refund = RefundTransactionUseCase(transaction_repository, user_repository, gateway_repository, settings_repository,
        _FakeFactory(gateway), service, events, uow, redis, recurring)
    refund_input = RefundTransactionDto(transaction_id=order_id, rollback_subscription=True, client_ip="127.0.0.1")
    assert not (await refund.system(refund_input)).refund_pending
    with pytest.raises(ConflictError):
        await refund.system(refund_input)
    assert gateway.refunded == [order_id] and calls == ["refund"]
    assert (await client.get(status_path, headers=owner)).json()["status"] == "REFUNDED"
    assert (await client.get(status_path, headers=peer)).status_code == 404
    restored = await subscription_repository.get_by_id(original.id)
    removed = await subscription_repository.get_by_id(issued.id)
    assert restored.status is SubscriptionStatus.ACTIVE and removed.status is SubscriptionStatus.DELETED
    assert restored.plan_snapshot.plan_id == original_plan.id and restored.remnawave_user_id == panel_id
    assert restored.expire_at == original.expire_at and len(remnawave_store)==1
    assert remnawave_store[panel_id]["hwidDeviceLimit"] == before_panel["hwidDeviceLimit"]
    assert datetime.datetime.fromisoformat(remnawave_store[panel_id]["expireAt"]) == datetime.datetime.fromisoformat(before_panel["expireAt"])
