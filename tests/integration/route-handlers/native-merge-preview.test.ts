import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), load: vi.fn(), save: vi.fn(), rate: vi.fn(), source: vi.fn(),
}));
vi.mock("@/app/_composition/remnashop-v1-runtime", async () => {
  const { nativeMergePreview } = await import("@/backend/integrations/remnashop/native-merge-preview");
  const { nativeTelegramActor, readTelegramSessionHandle } = await import("@/backend/integrations/remnashop/native-telegram-session");
  const { readBoundedResponseText, cancelUpstreamResponseBody } = await import("@/backend/integrations/http/upstream-http");
  const { ServiceError } = await import("@/backend/errors/service-error");
  return {
    nativeMergePreview, nativeTelegramActor, readTelegramSessionHandle,
    readBoundedResponseText, cancelUpstreamResponseBody, ServiceError,
    credentialedFetch:mocks.fetch, loadTelegramSession:mocks.load, saveNativeMergePreview:mocks.save,
    assertRateLimit:mocks.rate, validateRequestSource:mocks.source,
    nativeOrigin:() => new URL("https://stock.test"),
    getEnv:() => ({publicAppUrl:"https://cleanpay.test"}),
  };
});
import { POST } from "@/app/auth/v1/telegram/merge-preview/route";

const mailbox = "fixture@merge.invalid";
const opaque = "a".repeat(64);
const session = {actor:{id:5,telegram_id:7},accessToken:"fixture-session",expiresAt:Date.now()+240000};
const upstreamPreview = {
  status:"merge_required", merge_token:"fixture-token", expires_in:300,
  other:{subscriptions:1,transactions:0,referrals:0,identities:[{label:"private"}]},
};
const send = (body: object, cookie = "__Host-cleanpay-v1-telegram="+opaque) =>
  POST(new Request("https://cleanpay.test/auth/v1/telegram/merge-preview",{
    method:"POST",headers:{cookie,"content-type":"application/json"},body:JSON.stringify(body),
  }));
const codeBody = {action:"code",email:mailbox};
const verifyBody = {action:"verify",email:mailbox,code:"123456"};

describe("native Telegram merge fixture preview", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NODE_ENV","test");
    vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_WEBAPP","true");
    vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE","true");
    vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_ORIGIN","https://stock.test");
    vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_MAILBOX",mailbox);
    vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_ACTOR","5");
    vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_TELEGRAM","7");
    mocks.source.mockReturnValue({ok:true});
    mocks.load.mockResolvedValue(session);
    mocks.fetch.mockImplementation(async (url:URL) =>
      url.pathname.endsWith("/code") ? new Response(null,{status:204}) :
        url.pathname.endsWith("/verify") ? Response.json(upstreamPreview) : Response.json(session.actor));
    mocks.save.mockImplementation(async ({preview}) =>
      ({handle:"b".repeat(64),expiresIn:120,other:preview.other}));
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE","CLEAN_PAY_V1_TELEGRAM_WEBAPP","NODE_ENV"])(
    "disables the fixture via %s before touching upstream", async (entry) => {
      vi.stubEnv(entry, entry === "NODE_ENV" ? "production" : "false");
      expect((await send(codeBody)).status).toBe(404);
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );
  it("denies mismatched origin, unscoped mailbox, and foreign actor without OTP", async () => {
    mocks.source.mockReturnValueOnce({ok:false});
    expect((await send(codeBody)).status).toBe(403);
    expect((await send({...codeBody,email:"other@merge.test"})).status).toBe(403);
    expect((await send({...codeBody,email:"other@example.org"})).status).toBe(400);
    mocks.load.mockResolvedValueOnce({...session,actor:{id:6,telegram_id:7}});
    expect((await send(codeBody)).status).toBe(401);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("rejects duplicated cookie and unknown parameters", async () => {
    expect((await send(codeBody,"__Host-cleanpay-v1-telegram="+opaque+"; __Host-cleanpay-v1-telegram="+opaque)).status).toBe(401);
    expect((await send({...verifyBody,actor:5})).status).toBe(400);
    expect((await send({...verifyBody,code:"1234567"})).status).toBe(400);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("sends the code only after checking owner and retains no preview", async () => {
    const res = await send(codeBody);
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.fetch.mock.calls.map(([url]) => url.pathname)).toEqual([
      "/api/v1/users/me","/api/v1/users/me/identities/email/code",
    ]);
    expect(mocks.fetch.mock.calls[1][1].body).toBe(JSON.stringify({email:mailbox}));
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("exposes only counts, expiration, and a random local handle", async () => {
    const res = await send(verifyBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status:"merge_required", handle:"b".repeat(64), expiresIn:120,
      other:{subscriptions:1,transactions:0,referrals:0},
    });
    expect(mocks.fetch.mock.calls.map(([url]) => url.pathname)).toEqual([
      "/api/v1/users/me","/api/v1/users/me/identities/email/verify","/api/v1/users/me",
    ]);
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
      session:opaque, actor:session.actor, email:mailbox, preview:{merge_token:"fixture-token"},
    });
  });
  it("does not give a preview after revocation while verifying", async () => {
    mocks.load.mockResolvedValueOnce(session).mockResolvedValueOnce(session).mockResolvedValueOnce(null);
    expect((await send(verifyBody)).status).toBe(401);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("does not claim preview when stock reports a link or returns malformed data", async () => {
    for (const result of [{status:"linked"},{...upstreamPreview,other:{subscriptions:-1,referrals:0,transactions:0}}]) {
      mocks.fetch.mockResolvedValueOnce(Response.json(session.actor)).mockResolvedValueOnce(Response.json(result));
      expect((await send(verifyBody)).status).toBe(502);
    }
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("never relays stock errors or accepts a different fixture origin", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json(session.actor))
      .mockResolvedValueOnce(new Response("private upstream error",{status:400}));
    const res = await send(verifyBody);
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("");
    vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_ORIGIN","https://production.example");
    expect((await send(codeBody)).status).toBe(503);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });
});
