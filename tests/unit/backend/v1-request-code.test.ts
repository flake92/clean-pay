import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";
import { POST } from "@/app/auth/v1/email/request-code/route";
import { redisCommand } from "@/backend/cache/redis";
import { assertRateLimit } from "@/backend/limits/rate-limit";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", () => ({ assertRateLimit: vi.fn() }));
vi.mock("@/backend/config/env", () => ({ getEnv: () => ({ publicAppUrl: "https://app.test" }) }));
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
  expect(JSON.parse(options.body)).toEqual({email:"first.last+tag@googlemail.com"});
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
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(503);
    expect(result.headers.has("set-cookie")).toBe(false);
    expect(redisCommand).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
  }
});
