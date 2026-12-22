import { createReferralAttributionValue, referralAttributionCookieName } from "@/backend/integrations/referral/referral-attribution";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";
import { POST } from "@/app/auth/v1/email/request-code/route";
import { redisCommand } from "@/backend/cache/redis";
import { assertRateLimit } from "@/backend/limits/rate-limit";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", () => ({ assertRateLimit: vi.fn() }));
vi.mock("@/backend/config/env", () => ({ getEnv: () => ({ publicAppUrl: "https://app.test", rateLimitIdentitySecret:"synthetic-referral-only" }) }));
const fetchMock = vi.fn();
function post(body = { email: "First.Last+tag@GoogleMail.com" }, headers: Record<string,string> = {}) {
  return POST(new Request("https://app.test/auth/v1/email/request-code", {
    method: "POST", headers: { origin: "https://app.test", "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }));
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE", "true");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", "https://native.test");
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(redisCommand).mockResolvedValue("OK");
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("defaults to disabled and refuses production when opted in", async () => {
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE", undefined);
  expect((await post()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE", "true");
  vi.stubEnv("NODE_ENV", "production");
  expect((await post()).status).toBe(404);
  expect(fetchMock).not.toHaveBeenCalled();
});
it("rejects foreign origin and supplied attempt fields before upstream", async () => {
  expect((await post(undefined, { origin: "https://other.test" })).status).toBe(403);
  expect((await post({ email: "a@example.test", attempt: "foreign" } as {email:string})).status).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
});
it.each(["foreign", "expired", "replayed"])("never adopts an incoming %s attempt", async (old) => {
  fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
  const result = await post(undefined, { cookie: "__Host-cleanpay-v1-attempt=" + old, authorization: "Bearer synthetic" });
  expect(result.status).toBe(204);
  expect(await result.text()).toBe("");
  const cookie = result.cookies.get("__Host-cleanpay-v1-attempt")!;
  expect(cookie.value).toMatch(/^[a-f0-9]{64}$/);
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite:"strict", maxAge:600 });
  const digest = createHash("sha256").update(cookie.value).digest("hex");
  expect(redisCommand).toHaveBeenCalledWith(["SET","clean-pay:v1:email-attempt:"+digest,
    JSON.stringify({email:"first.last+tag@googlemail.com",canonical:"firstlast@gmail.com"}),"NX","EX",600]);
  const [url, options] = fetchMock.mock.calls[0];
  expect(String(url)).toBe("https://native.test/api/v1/auth/email/code");
  expect(options.headers).toEqual({"content-type":"application/json"});
  expect(options.redirect).toBe("error");
  expect(JSON.parse(options.body)).toEqual({email:"first.last+tag@googlemail.com",locale:"ru"});
  expect(assertRateLimit).toHaveBeenCalledTimes(2);
});
it("does not register an attempt on provider refusal", async () => {
  fetchMock.mockResolvedValue(new Response(null,{status:403}));
  const result = await post();
  expect(result.status).toBe(502);
  expect(result.headers.has("set-cookie")).toBe(false);
  expect(redisCommand).not.toHaveBeenCalled();
});
it("does not issue a cookie if Redis rejects registration", async () => {
  fetchMock.mockResolvedValue(new Response(null,{status:204}));
  vi.mocked(redisCommand).mockResolvedValue(null);
  const result = await post();
  expect(result.status).toBe(503);
  expect(result.headers.has("set-cookie")).toBe(false);
});

it("allows anonymous routing to both exact OTP paths", () => {
  expect(isPublicPath("/auth/v1/email/request-code")).toBe(true);
  expect(isPublicPath("/auth/v1/email/verify")).toBe(true);
});

it("uses one bounded native code attempt without retry or a cookie on timeout", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    fetchMock.mockRejectedValue(new DOMException("native fixture timed out", "TimeoutError"));
    const result = await post();
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(503);
    expect(result.headers.has("set-cookie")).toBe(false);
    expect(redisCommand).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
  }
});


function referralBody(){
  return JSON.parse(fetchMock.mock.calls.at(-1)?.[1].body);
}
it("sends a signed unique referral only once in the stock OTP request body",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ATTRIBUTION","true");
  fetchMock.mockResolvedValue(new Response(null,{status:204}));
  const signed=createReferralAttributionValue("NATIVEFIXTURE");
  const result=await post(undefined,{cookie:"other=irrelevant; "+referralAttributionCookieName+"="+signed});
  expect(result.status).toBe(204);
  expect(referralBody()).toEqual({email:"first.last+tag@googlemail.com",locale:"ru",ref:"NATIVEFIXTURE"});
  expect(fetchMock.mock.calls[0][1].headers).toEqual({"content-type":"application/json"});
  expect(fetchMock).toHaveBeenCalledOnce();
});
it("never forwards stale, altered, duplicate, or disabled referral attribution",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ATTRIBUTION","true");
  fetchMock.mockResolvedValue(new Response(null,{status:204}));
  const signed=createReferralAttributionValue("NATIVEFIXTURE");
  const stale=createReferralAttributionValue("NATIVEFIXTURE",new Date(Date.now()-40*24*60*60*1000));
  const prefix=referralAttributionCookieName+"=";
  for(const cookie of [prefix+stale,prefix+signed.replace("NATIVEFIXTURE","ALT"),prefix+signed+"; "+prefix+signed,"other="+signed]){
    expect((await post(undefined,{cookie})).status).toBe(204);
    expect(referralBody()).not.toHaveProperty("ref");
  }
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ATTRIBUTION","");
  expect((await post(undefined,{cookie:prefix+signed})).status).toBe(204);
  expect(referralBody()).not.toHaveProperty("ref");
});
it("does not accept an unsigned referral in the public request body",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ATTRIBUTION","true");
  expect((await post({email:"dummy@example.test",ref:"CONFLICT"} as {email:string})).status).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
});
