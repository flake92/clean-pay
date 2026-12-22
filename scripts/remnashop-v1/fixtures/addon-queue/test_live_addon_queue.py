from types import SimpleNamespace
from sqlalchemy import text
from remnapy import RemnawaveSDK
from decimal import Decimal
from pathlib import Path
from uuid import uuid4
import asyncio,asyncpg,httpx,os,pytest
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession
from taskiq.receiver.receiver import Receiver
from app.core.config import AppConfig
from app.core.constants import GB_TO_BYTES
from app.core.enums import AddOnType
from app.core.stream_broker import AckedStreamBroker
from app.modules.plans.dto import CreateAddOnDto
from app.modules.subscriptions.dto import GrantAddOnDto
from app.modules.subscriptions.term_gate import fixture_gate_enabled
from app.modules.subscriptions.usecases import GrantAddOnUseCase
from tests.modules.subscriptions.test_grant_addon import _create_subscription

@pytest.fixture
async def session(engine):
    assert os.environ["DATABASE_HOST"]=="127.0.0.1"
    assert int(os.environ["DATABASE_PORT"]) in {55477,55478}
    async with AsyncSession(engine,expire_on_commit=False,autoflush=False) as fresh:
        yield fresh

async def test_one_live_addon_lost_ack_real_panel(
    plan_repository, subscription_repository, addon_repository, user_repository, settings_repository,
    remnawave_sdk, uow, event_publisher, monkeypatch, session,
):
    mk=lambda n:_create_subscription(plan_repository,subscription_repository,user_repository,
        settings_repository,remnawave_sdk,uow,event_publisher,n)
    assert os.environ["CP_ADDON_TEST_MODE"]=="single-synthetic-no-payment"
    assert os.environ["REMNAWAVE_HOST"]=="http://127.0.0.1:56028"
    assert os.environ["REMNAWAVE_TOKEN"]=="synthetic-test-never-connected"
    assert os.environ["BOT_API_URL"]=="http://127.0.0.1:56028"
    uid=int(os.environ["CP_PANEL_TEST_USER_ID"])
    name=os.environ["CP_PANEL_TEST_USERNAME"]
    assert uid>0 and name.startswith("cp") and name.isalnum()
    owner,bid=await mk(96702)  # helper uses existing FakeUserStore; no real checkout
    changed=await subscription_repository.session.execute(text(
        "UPDATE public.subscriptions SET remnawave_user_id=:uid WHERE id=:bid AND user_id=:owner RETURNING id"),
        {"uid":uid,"bid":bid,"owner":owner.id})
    assert changed.scalar_one()==bid
    await uow.commit()
    lost=await subscription_repository.get_by_id(bid)
    assert lost.remnawave_user_id==uid and lost.effective_traffic_limit==100
    addon=await addon_repository.create(CreateAddOnDto(name="fixture-traffic",type=AddOnType.TRAFFIC,
        amount=50,base_price=Decimal("1.99")))
    await uow.commit()
    assert os.environ["REDIS_HOST"]=="127.0.0.1"
    assert int(os.environ["REDIS_PORT"]) in {56409,56410}
    db=await asyncpg.connect(host="127.0.0.1",port=int(os.environ["DATABASE_PORT"]),database="postgres",
        user=os.environ["DATABASE_USER"],password=os.environ["DATABASE_PASSWORD"])
    ds=Path(__file__).resolve().parent
    queue="fixture-addon-"+uuid4().hex
    fixture_approvals={"fixture-lost":lost}
    updates=[]
    status=[]
    password=os.environ.pop("CP_SCOPED_PANEL_TOKEN")
    assert 20<len(password)<8192 and not any(x.isspace() for x in password)
    hdr={"Authorization":"Bearer "+password,"x-forwarded-proto":"https","x-forwarded-for":"127.0.0.1"}
    actual_requests=[]
    async def watch(r):
        assert (r.url.scheme,r.url.host,r.url.port)==("http","127.0.0.1",55874) and not r.url.query
        if r.method=="PATCH":
            assert r.url.path=="/api/users" and not actual_requests
            actual_requests.append(r.method)
        else:
            assert r.method=="GET" and r.url.path in (f"/api/users/{uid}",f"/api/users/by-username/{name}")
    async def read_only(r):
        assert r.method=="GET"
        await watch(r)
    def client(hook):
        return httpx.AsyncClient(base_url="http://127.0.0.1:55874/api",headers=hdr,
                                 trust_env=False,follow_redirects=False,timeout=8,event_hooks={"request":[hook]})
    wclient,rclient=client(watch),client(read_only)
    writer=RemnawaveSDK(client=wclient).users
    panel=RemnawaveSDK(client=rclient).users
    def shape(user):
        return (user.id,user.username,user.expire_at,user.status,user.hwid_device_limit,user.traffic_limit_bytes)
    async def compare_read(expect):
        by_id=shape(await panel.get_user_by_id(uid))
        by_name=shape(await panel.get_user_by_username(name))
        assert by_id==by_name and by_id[:2]==(uid,name) and by_id[-1]==expect
        return by_id
    before=await compare_read(100*GB_TO_BYTES)
    assert before[4]==1
    async def patch(dto):
        updates.append(dto.id)  # count consumer attempts before safety fence
        assert updates==[uid]
        assert dto.model_dump(exclude_none=True)=={"id":uid,"traffic_limit_bytes":150*GB_TO_BYTES}
        await writer.update_user(dto)
        after=await compare_read(150*GB_TO_BYTES)
        assert before[:-1]==after[:-1]
        raise httpx.ReadTimeout("fixture: actual panel write verified, response discarded")
    real=SimpleNamespace(users=SimpleNamespace(update_user=patch))
    grant=GrantAddOnUseCase(subscription_repository,addon_repository,user_repository,real,uow,event_publisher)
    async def inspect_panel_and_shop(target,key):
        # Second client-facing SDK operation following PATCH; MockTransport only.
        remote=await panel.get_user_by_id(target.remnawave_user_id)
        async with uow:
            actual=await subscription_repository.get_by_id(target.id)
            granted=await subscription_repository.addon_grant_exists(key)
        assert remote.id==target.remnawave_user_id
        return granted,actual.effective_traffic_limit,remote.traffic_limit_bytes
    def new_broker():
        broker=AckedStreamBroker(AppConfig.get().redis.dsn,queue_name=queue,xread_block=100)
        @broker.task(task_name="fixture_grant_addon_deferred")
        async def handler(key: str) -> str:
            row=await db.fetchrow("SELECT * FROM cp_intent_lab.claim_bound_addon_lab($1)",key)
            admission=row["outcome"]
            if admission=="DISPATCH_ONCE":
                async with uow:
                    target=await subscription_repository.get_by_id(row["chosen_sub"])
                assert row["chosen_addon"]==addon.id
            else:
                assert row["chosen_sub"] is None and row["chosen_addon"] is None
            if admission!="DISPATCH_ONCE":
                status.append(admission);return admission
            token=fixture_gate_enabled.set(True)
            try:
                try:
                    # Same arguments and use case as the stock Taskiq grant_addon_task.
                    await grant.system(GrantAddOnDto(subscription_id=target.id,addon_id=addon.id,idempotency_key=key))
                except httpx.ReadTimeout:
                    observed=await inspect_panel_and_shop(target,key)
                    assert observed==(False,100,150*GB_TO_BYTES)
                    await db.execute("UPDATE cp_intent_lab.addon_wait SET state='REVIEW' WHERE k=$1 AND state='CLAIMED'",key)
                    status.append("REVIEW");return "REVIEW"
                assert await inspect_panel_and_shop(target,key)==(True,150,150*GB_TO_BYTES)
                await db.execute("UPDATE cp_intent_lab.addon_wait SET state='CONFIRMED' WHERE k=$1 AND state='CLAIMED'",key)
                status.append("CONFIRMED");return "CONFIRMED"
            finally:fixture_gate_enabled.reset(token)
        return broker,handler
    async def deliver(active,key,want):
        broker,handler=active
        await handler.kiq(key)
        listen=broker.listen()
        try:
            message=await asyncio.wait_for(anext(listen),5)
            receiver=Receiver(broker,max_async_tasks=1,run_startup=False)
            await asyncio.wait_for(receiver.callback(message,raise_err=True),8)
            assert status[-1]==want, (status,key,want)
            async with Redis(connection_pool=broker.connection_pool) as r:
                assert (await r.xpending(queue,"taskiq"))["pending"]==0
        finally:await listen.aclose()
    broker1,broker2=new_broker(),new_broker()
    try:
        for f in ("original-ddl.sql","expiry.sql","addon.sql","scope.sql"):await db.execute((ds/f).read_text())
        for key,row in fixture_approvals.items():
            await db.execute("""INSERT INTO cp_intent_lab.approved_addon
                SELECT $1,$2,$3,$4,id,type::text,amount FROM public.addons WHERE id=$5""",key,row.user_id,row.id,row.remnawave_user_id,addon.id)
            assert await db.fetchval("SELECT cp_intent_lab.defer_addon_lab($1,$2,$3,$4)",key,row.user_id,row.id,addon.id)=="RECORDED"
        await broker1[0].startup()
        try:
            await deliver(broker1,"fixture-lost","REVIEW")
        finally:await broker1[0].shutdown()
        await broker2[0].startup()
        try:
            await deliver(broker2,"fixture-lost","DO_NOT_RESEND")
            assert updates==[uid] and actual_requests==["PATCH"]
            assert await inspect_panel_and_shop(lost,"fixture-lost")== (False,100,150*GB_TO_BYTES)
            assert await db.fetchval("SELECT state FROM cp_intent_lab.addon_wait WHERE k='fixture-lost'")=="REVIEW"
            assert (await compare_read(150*GB_TO_BYTES))[:-1]==before[:-1]
            print("PASS one real PATCH; restarted receiver rejects redelivery; quota, term, devices read independently")
        finally:
            async with Redis(connection_pool=broker2[0].connection_pool) as client: await client.delete(queue)
            await broker2[0].shutdown()
    finally:
        await db.close()
        await wclient.aclose()
        await rclient.aclose()
