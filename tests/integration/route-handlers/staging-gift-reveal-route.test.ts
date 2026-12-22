import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/auth/v1/session/gifts/staging-reveal/route";
import { fixtureGiftKeys, openFixtureGift, sealFixtureGift } from "@/app/_composition/staging-gift-envelope";
import { fixtureRevealConnection } from "@/app/_composition/staging-gift-reveal-runtime";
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
const endpoint="https://cleanpay.fixture.invalid/auth/v1/session/gifts/staging-reveal";
const dedicated="postgresql://cleanpay_gift_fixture_reader:synthetic@127.0.0.1:6543/cleanpay_gift_checkout_staging";
const enc=Buffer.alloc(32,3).toString("base64url"), lookup=Buffer.alloc(32,4).toString("base64url");
const code="FIXTURE-ONLY-NOT-VALID";
const req=(body:object={operationId},url=endpoint)=>new Request(url,{
  method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),
});

beforeEach(()=>{
  vi.resetAllMocks();vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL","true");
  vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL_DB_URL",dedicated);
  vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_ENCRYPT_KEY",enc);vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_LOOKUP_KEY",lookup);
  db.trustedSource.mockReturnValue({ok:true});
  actor.stillCurrent.mockResolvedValue(true);vi.mocked(resolveVerifiedNativeGiftActor).mockResolvedValue(actor);
});
afterEach(()=>vi.unstubAllEnvs());

describe("local fixture gift reveal",()=>{
  it("fails closed by default, on production, and before storage for invalid source or identity",async()=>{
    vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL","");
    expect((await POST(req())).status).toBe(404);
    vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL","true");
    db.trustedSource.mockReturnValueOnce({ok:false});
    expect((await POST(req())).status).toBe(403);
    expect((await POST(req({operationId,ownerId:3}))).status).toBe(400);
    expect((await POST(req({operationId},endpoint+"?ownerId=3"))).status).toBe(400);
    vi.mocked(resolveVerifiedNativeGiftActor).mockResolvedValueOnce({ok:false,status:401});
    expect((await POST(req())).status).toBe(401);
    vi.stubEnv("NODE_ENV","production");
    expect((await POST(req())).status).toBe(404);
    expect(db.connect).not.toHaveBeenCalled();
  });
  it("binds the ciphertext and lookup to the verified origin, owner and exact invoice",()=>{
    const k=fixtureGiftKeys(enc,lookup)!;
    const blob=sealFixtureGift(code,binding,k);
    expect(JSON.stringify(blob)).not.toContain(code);
    expect(openFixtureGift(blob,binding,k)).toBe(code);
    expect(openFixtureGift(blob,{...binding,ownerId:4},k)).toBe(null);
    expect(openFixtureGift(blob,{...binding,origin:"https://other.invalid"},k)).toBe(null);
    expect(openFixtureGift(blob,{...binding,externalId:"wrong"},k)).toBe(null);
    expect(openFixtureGift({...blob,handle:"f".repeat(64)},binding,k)).toBe(null);
    expect(fixtureGiftKeys(enc,enc)).toBe(null);
    expect(fixtureRevealConnection(dedicated)).toBe(dedicated);
    expect(fixtureRevealConnection(dedicated.replace("127.0.0.1","example.org"))).toBe(null);
    expect(fixtureRevealConnection(dedicated.replace("fixture_reader","checkout_dispatch"))).toBe(null);
  });
  it("denies a session revoked while reading even when exact ciphertext was found",async()=>{
    const blob=sealFixtureGift(code,binding,fixtureGiftKeys(enc,lookup)!);
    db.query.mockResolvedValueOnce({rows:[{database:"cleanpay_gift_checkout_staging",role:"cleanpay_gift_fixture_reader"}]})
      .mockResolvedValueOnce({rows:[{external_id:binding.externalId,sealed_code:blob,expires_at_ms:String(Date.now()+60_000)}]});
    actor.stillCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const reply=await POST(req());
    expect(reply.status).toBe(401);
    expect(await reply.text()).toBe("");
  });
  it("reveals only to the fixture buyer after one independently installed simulated settlement",async()=>{
    const sql = new PGlite();
    try {
      for(const path of ["staging-gift-checkout-journal.sql","staging-gift-fixture-settlement.sql","staging-gift-fixture-envelope-reader.sql"]){
        await sql.exec(await readFile("scripts/remnashop-v1/"+path,"utf8"));
      }
      const hash="a".repeat(64), event="00000000-0000-4000-8000-000000000002";
      await sql.query("SELECT * FROM cleanpay_gift_checkout_staging.reserve_invoice($1,3,$2,$3,1500,'USD','fixture-only-provider')",[origin,operationId,hash]);
      await sql.query("SELECT cleanpay_gift_checkout_staging.bind_invoice($1,3,$2,'fixture-only-provider',$3)",[origin,operationId,binding.externalId]);
      const settled=await sql.query("SELECT cleanpay_gift_checkout_staging.install_fixture_settlement($1,3,$2,$3,1500,'USD',$4,$5,$6,clock_timestamp(),$7::jsonb) AS result",
        [origin,operationId,hash,binding.externalId,event,"b".repeat(64),JSON.stringify(sealFixtureGift(code,binding,fixtureGiftKeys(enc,lookup)!))]);
      expect(settled.rows).toEqual([{result:"ISSUED"}]);
      await sql.exec("CREATE ROLE cleanpay_gift_fixture_reader; GRANT USAGE ON SCHEMA cleanpay_gift_checkout_staging TO cleanpay_gift_fixture_reader; GRANT EXECUTE ON FUNCTION cleanpay_gift_checkout_staging.read_own_fixture_envelope(text,integer,uuid) TO cleanpay_gift_fixture_reader; SET ROLE cleanpay_gift_fixture_reader");
      db.query.mockImplementation(async (stmt: string, values: unknown[] = []) => {
        if(stmt.startsWith("SELECT current_database")) return {rows:[{database:"cleanpay_gift_checkout_staging",role:"cleanpay_gift_fixture_reader"}]};
        return sql.query(stmt,values);
      });
      const reply=await POST(req());
      expect(reply.status).toBe(200);
      expect(reply.headers.get("cache-control")).toBe("private, no-store");
      expect(await reply.json()).toEqual({simulated:true,code});
      vi.mocked(resolveVerifiedNativeGiftActor).mockResolvedValueOnce({...actor,accountId:4});
      const wrong=await POST(req());
      expect(wrong.status).toBe(404);expect(await wrong.text()).toBe("");
      await expect(sql.query("SELECT * FROM cleanpay_gift_checkout_staging.fixture_issuance")).rejects.toMatchObject({code:"42501"});
    } finally {await sql.close();}
  });
});
