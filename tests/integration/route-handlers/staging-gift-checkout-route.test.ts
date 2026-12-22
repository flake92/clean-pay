import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/auth/v1/session/gifts/staging-checkout/route";
import { fixtureCheckoutConnection } from "@/app/_composition/staging-gift-checkout-runtime";
import { resolveVerifiedNativeGiftActor } from "@/app/auth/v1/session/gifts/verified-actor";

const db = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn(), end: vi.fn(), trustedSource: vi.fn() }));
vi.mock("pg", () => ({ Client: class { query = db.query; connect = db.connect; end = db.end; } }));
vi.mock("@/app/_composition/remnashop-v1-runtime", () => ({
  getEnv: () => ({ publicAppUrl: "https://cleanpay.fixture.invalid" }),
  nativeSessionEnabled: () => true,
  readBoundedResponseText: async (r: Response, options: { maxBytes: number }) => {
    const body = await r.text();
    if (new TextEncoder().encode(body).length > options.maxBytes) throw Error("bounded fixture reader");
    return body;
  },
  validateRequestSource: db.trustedSource,
}));
vi.mock("@/app/auth/v1/session/gifts/verified-actor", () => ({ resolveVerifiedNativeGiftActor: vi.fn() }));
const origin = "https://native.fixture.invalid";
const actor = { ok: true as const, origin, accountId: 3, stillCurrent: vi.fn() };
const selection = { operationId: "00000000-0000-4000-8000-000000000001", quoteHash: "a".repeat(64) };
const endpoint = "https://cleanpay.fixture.invalid/auth/v1/session/gifts/staging-checkout";
const dedicated = "postgresql://cleanpay_gift_checkout_dispatch:synthetic@127.0.0.1:6543/cleanpay_gift_checkout_staging";
const req = (body: object = selection, url = endpoint) => new Request(url, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_CHECKOUT", "true");
  vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_DB_URL", dedicated);
  db.trustedSource.mockReturnValue({ ok: true });
  actor.stillCurrent.mockResolvedValue(true);
  vi.mocked(resolveVerifiedNativeGiftActor).mockResolvedValue(actor);
});
afterEach(() => vi.unstubAllEnvs());

describe("local-only gift fixture checkout route", () => {
  it("off by default and always disabled in production without any auth/database calls", async () => {
    vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_CHECKOUT", "");
    expect((await POST(req())).status).toBe(404);
    vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_CHECKOUT", "true");
    vi.stubEnv("NODE_ENV", "production");
    expect((await POST(req())).status).toBe(404);
    expect(resolveVerifiedNativeGiftActor).not.toHaveBeenCalled();
    expect(db.connect).not.toHaveBeenCalled();
  });
  it("rejects foreign origin, query, untrusted account/amount, oversized payload, or absent verified session", async () => {
    db.trustedSource.mockReturnValueOnce({ ok: false });
    expect((await POST(req())).status).toBe(403);
    expect((await POST(req(selection, endpoint+"?ownerId=4"))).status).toBe(400);
    expect((await POST(req({ ...selection, ownerId: 4, amount: 1 }))).status).toBe(400);
    expect((await POST(req({ ...selection, excess: "x".repeat(600) }))).status).toBe(400);
    vi.mocked(resolveVerifiedNativeGiftActor).mockResolvedValueOnce({ ok: false, status: 401 });
    expect((await POST(req())).status).toBe(401);
    expect(db.connect).not.toHaveBeenCalled();
  });
  it("fails closed for missing/different local role, DB, host or URL overrides", async () => {
    expect(fixtureCheckoutConnection(dedicated)).toBe(dedicated);
    for(const url of ["",dedicated+"?options=abc",dedicated.replace("127.0.0.1","example.org"),
      dedicated.replace("checkout_dispatch","other_user"),dedicated.replace("checkout_staging","production")]){
      expect(fixtureCheckoutConnection(url)).toBe(null);
    }
    vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_DB_URL", "");
    expect((await POST(req())).status).toBe(503);
    expect(db.connect).not.toHaveBeenCalled();
    vi.stubEnv("CLEAN_PAY_V1_GIFT_FIXTURE_DB_URL", dedicated);
    db.query.mockResolvedValueOnce({ rows: [{database:"production",role:"cleanpay_gift_checkout_dispatch"}] });
    expect((await POST(req())).status).toBe(503);
    expect(db.query).toHaveBeenCalledTimes(1);
  });
  it("joins the real route with the staging quote and journal SQL and returns only a simulated invoice", async () => {
    const sql = new PGlite();
    try {
      await sql.exec(await readFile("scripts/remnashop-v1/staging-gift-checkout-journal.sql","utf8"));
      await sql.exec(await readFile("scripts/remnashop-v1/staging-gift-fixture-offers.sql","utf8"));
      await sql.query("INSERT INTO cleanpay_gift_checkout_staging.fixture_quotes (native_origin,owner_id,operation_id,quote_hash,price_minor,currency,valid_until) VALUES ($1,3,$2,$3,1500,'USD',now()+interval '10 minutes')",[origin,selection.operationId,selection.quoteHash]);
      await sql.exec("CREATE ROLE cleanpay_gift_checkout_dispatch; GRANT USAGE ON SCHEMA cleanpay_gift_checkout_staging TO cleanpay_gift_checkout_dispatch; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA cleanpay_gift_checkout_staging TO cleanpay_gift_checkout_dispatch; SET ROLE cleanpay_gift_checkout_dispatch");
      db.query.mockImplementation(async (stmt: string, values: unknown[] = []) => {
        if(stmt.startsWith("SELECT current_database")) return { rows: [{database:"cleanpay_gift_checkout_staging",role:"cleanpay_gift_checkout_dispatch"}] };
        return sql.query(stmt,values);
      });
      const result = await POST(req());
      expect(result.status).toBe(202);
      expect(result.headers.get("cache-control")).toBe("private, no-store");
      expect(await result.json()).toEqual({ simulated:true,invoiceRef:"fixture-"+selection.operationId });
      expect(await (await POST(req())).json()).toEqual({ simulated:true,invoiceRef:"fixture-"+selection.operationId });
      expect((await POST(req({ ...selection, quoteHash: "b".repeat(64) }))).status).toBe(503);
      vi.mocked(resolveVerifiedNativeGiftActor).mockResolvedValueOnce({ ...actor, accountId: 4 });
      expect((await POST(req())).status).toBe(503);
      await expect(sql.query("SELECT * FROM cleanpay_gift_checkout_staging.fixture_quotes")).rejects.toMatchObject({code:"42501"});
      await sql.exec("RESET ROLE");
      expect((await sql.query("SELECT count(*)::int AS count, min(state) AS state FROM cleanpay_gift_checkout_staging.invoice_intents")).rows)
        .toEqual([{count:1,state:"PENDING"}]);
    } finally { await sql.close(); }
  });
});
