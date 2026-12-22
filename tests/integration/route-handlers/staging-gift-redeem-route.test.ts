import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/auth/v1/session/gifts/staging-redeem/route";
import { fixtureGiftKeys, fixtureGiftClaimDigest, sealFixtureGift } from "@/app/_composition/staging-gift-envelope";
import { fixtureRedeemConnection } from "@/app/_composition/staging-gift-redeem-runtime";
import { resolveVerifiedNativeGiftActor } from "@/app/auth/v1/session/gifts/verified-actor";

const db = vi.hoisted(() => ({ query:vi.fn(),connect:vi.fn(),end:vi.fn(),trustedSource:vi.fn() }));
vi.mock("pg",() => ({ Client:class { query=db.query; connect=db.connect; end=db.end; } }));
vi.mock("@/app/_composition/remnashop-v1-runtime",() => ({
  getEnv: () => ({ publicAppUrl:"https://cleanpay.fixture.invalid" }),
  nativeSessionEnabled:() => true,
  readBoundedResponseText:async (r:Response,options:{maxBytes:number}) => {
    const body=await r.text(); if(new TextEncoder().encode(body).length>options.maxBytes)throw Error("bounded fixture reader"); return body;
  },
  validateRequestSource:db.trustedSource,
}));
vi.mock("@/app/auth/v1/session/gifts/verified-actor",() => ({resolveVerifiedNativeGiftActor:vi.fn()}));

const origin="https://native.fixture.invalid";
const actor={ok:true as const,origin,accountId:3,stillCurrent:vi.fn()};
const operationId="00000000-0000-4000-8000-000000000001";
const binding={origin,ownerId:3,operationId,externalId:"fixture-"+operationId};
const endpoint="https://cleanpay.fixture.invalid/auth/v1/session/gifts/staging-redeem";
const dedicated="postgresql://cleanpay_gift_fixture_claim:synthetic@127.0.0.1:6543/cleanpay_gift_checkout_staging";
const enc=Buffer.alloc(32,3).toString("base64url"), lookup=Buffer.alloc(32,4).toString("base64url");
const code="FIXTURE-ONLY-NOT-VALID";
const req=(body:object={operationId,code},url=endpoint)=>new Request(url,{
  method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),
});

beforeEach(()=>{
  vi.resetAllMocks();vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM","true");
  vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM_DB_URL",dedicated);
  vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_ENCRYPT_KEY",enc);vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_LOOKUP_KEY",lookup);
  db.trustedSource.mockReturnValue({ok:true});
  actor.stillCurrent.mockResolvedValue(true);vi.mocked(resolveVerifiedNativeGiftActor).mockResolvedValue(actor);
});
afterEach(()=>vi.unstubAllEnvs());



describe("local fixture redeem",()=>{
  it("fails closed before any database connection on bad source, auth, input, or production",async()=>{
    vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM","");
    expect((await POST(req())).status).toBe(404);
    vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM","true");
    db.trustedSource.mockReturnValueOnce({ok:false});
    expect((await POST(req())).status).toBe(403);
    expect((await POST(req({operationId,code,recipientId:4}))).status).toBe(400);
    expect((await POST(req({operationId,code:"a".repeat(1500)}))).status).toBe(400);
    expect((await POST(req({operationId,code},endpoint+"?code=not-in-url"))).status).toBe(400);
    vi.mocked(resolveVerifiedNativeGiftActor).mockResolvedValueOnce({ok:false,status:401});
    expect((await POST(req())).status).toBe(401);
    vi.stubEnv("NODE_ENV","production");
    expect((await POST(req())).status).toBe(404);
    expect(db.connect).not.toHaveBeenCalled();
  });
  it("binds exact synthetic DB role and submits opaque code digest for verified actor only",async()=>{
    const k=fixtureGiftKeys(enc,lookup)!;
    const blob=sealFixtureGift(code,binding,k);
    expect(fixtureGiftClaimDigest(code,origin,k)).toBe(blob.handle);
    expect(fixtureGiftClaimDigest(code,"https://other.invalid",k)).not.toBe(blob.handle);
    expect(fixtureRedeemConnection(dedicated)).toBe(dedicated);
    expect(fixtureRedeemConnection(dedicated.replace("127.0.0.1","example.org"))).toBe(null);
    expect(fixtureRedeemConnection(dedicated.replace("fixture_claim","fixture_reader"))).toBe(null);
    db.query.mockResolvedValueOnce({rows:[{database:"cleanpay_gift_checkout_staging",role:"cleanpay_gift_fixture_claim"}]})
      .mockResolvedValueOnce({rows:[{verdict:"RECORDED"}]});
    const reply=await POST(req());
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("private, no-store");
    expect(await reply.json()).toEqual({simulated:true,recorded:true});
    expect(db.query.mock.calls[1][1]).toEqual([origin,blob.handle,3,operationId,expect.any(String)]);
    expect(JSON.stringify(db.query.mock.calls)).not.toContain(code);
  });
  it("does not reserve after revoked session and does not expose a late result",async()=>{
    const scoped={rows:[{database:"cleanpay_gift_checkout_staging",role:"cleanpay_gift_fixture_claim"}]};
    db.query.mockResolvedValueOnce(scoped);
    actor.stillCurrent.mockResolvedValueOnce(false);
    expect((await POST(req())).status).toBe(401);
    expect(db.query).toHaveBeenCalledTimes(1);
    db.query.mockResolvedValueOnce(scoped).mockResolvedValueOnce({rows:[{verdict:"RECORDED"}]});
    actor.stillCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const response=await POST(req());
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
  });
});
