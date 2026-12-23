import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/auth/v1/email/verify/route";
import { redisCommand } from "@/backend/cache/redis";
import { assertRateLimit } from "@/backend/limits/rate-limit";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", () => ({ assertRateLimit: vi.fn() }));
vi.mock("@/backend/config/env", () => ({ getEnv: () => ({ publicAppUrl: "https://app.test",
  webRefreshKeyring: { primary: { id: "fixture", secret: "synthetic-encryption-key" }, previous: [] } }) }));
const fetchMock = vi.fn();
const proof = "a".repeat(64);
const cookie = "__Host-cleanpay-v1-attempt=" + proof;
const key = "clean-pay:v1:email-attempt:" + createHash("sha256").update(proof).digest("hex");
const stored = JSON.stringify({ email: "first.last+tag@googlemail.com", canonical: "firstlast@gmail.com" });
function post(input: unknown = { code: "123456" }, headers: Record<string, string> = {}) {
  return POST(new Request("https://app.test/auth/v1/email/verify", {
    method: "POST", headers: { origin: "https://app.test", "content-type": "application/json", cookie, ...headers },
    body: JSON.stringify(input),
  }));
}
function issued(refreshName = "cabinet_refresh_token") {
  const headers = new Headers();
  headers.append("set-cookie", refreshName + "=native-refresh; HttpOnly; Secure");
  headers.append("set-cookie", "cabinet_csrf_token=native-csrf; Secure");
  return Response.json({ access_token: "native.jwt.value", expires_in: 900 }, { headers });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE", "true");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", "https://native.test");
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(redisCommand).mockResolvedValue(stored);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("does not bypass default-off, production, origin, or the exact input contract", async () => {
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE", undefined);
  expect((await post()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE", "true");
  vi.stubEnv("NODE_ENV", "production");
  expect((await post()).status).toBe(404);
  vi.stubEnv("NODE_ENV", "test");
  expect((await post(undefined, { origin: "https://other.test" })).status).toBe(403);
  expect((await post({ code: "123456", email: "spoof@example.test" })).status).toBe(400);
  expect((await post(undefined, { cookie: cookie + "; " + cookie })).status).toBe(401);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("consumes once, uses server-owned email and returns no local/upstream token", async () => {
  fetchMock.mockResolvedValueOnce(issued())
    .mockResolvedValueOnce(Response.json({ id: 12, email: "firstlast@gmail.com" }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.mocked(redisCommand).mockResolvedValueOnce(stored).mockResolvedValueOnce(null);
  const responses = await Promise.all([post(undefined, { authorization: "Bearer client", cookie: cookie + "; cabinet_refresh_token=client" }), post()]);
  expect(responses.map((r) => r.status).sort()).toEqual([204, 401]);
  expect(redisCommand).toHaveBeenNthCalledWith(1, ["GETDEL", key]);
  expect(redisCommand).toHaveBeenNthCalledWith(2, ["GETDEL", key]);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  const [verifyUrl, verifyInit] = fetchMock.mock.calls[0];
  expect(String(verifyUrl)).toBe("https://native.test/api/v1/auth/email/verify");
  expect(verifyInit.headers).toEqual({ "content-type": "application/json" });
  expect(verifyInit.redirect).toBe("error");
  expect(JSON.parse(verifyInit.body)).toEqual({ email: "first.last+tag@googlemail.com", code: "123456" });
  expect(fetchMock.mock.calls[1][1].headers).toEqual({ authorization: "Bearer native.jwt.value" });
  expect(String(fetchMock.mock.calls[2][0])).toBe("https://native.test/api/v1/auth/logout");
  expect(fetchMock.mock.calls[2][1].headers).toEqual({
    cookie: "cabinet_refresh_token=native-refresh; cabinet_csrf_token=native-csrf",
    "x-csrf-token": "native-csrf",
  });
  const result = responses.find((r) => r.status === 204)!;
  expect(await result.text()).toBe("");
  expect(result.headers.getSetCookie()).toHaveLength(1);
  expect(result.cookies.get("__Host-cleanpay-v1-attempt")).toMatchObject({ value: "", maxAge: 0 });
  expect(result.headers.get("set-cookie")).not.toContain("native");
});

it("rejects foreign/expired proofs without contacting upstream", async () => {
  vi.mocked(redisCommand).mockResolvedValue(null);
  expect((await post(undefined, { cookie: "__Host-cleanpay-v1-attempt=" + "b".repeat(64) })).status).toBe(401);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("does not use a dashboard-style cookie or a failed provider response", async () => {
  fetchMock.mockResolvedValueOnce(issued("refresh_token"))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await post()).status).toBe(502);
  expect((await post()).status).toBe(401);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("cleans up on profile mismatch and fails closed on rejected cleanup", async () => {
  fetchMock.mockResolvedValueOnce(issued())
    .mockResolvedValueOnce(Response.json({ id: 3, email: "different@example.test" }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(issued())
    .mockResolvedValueOnce(Response.json({ id: 3, email: "firstlast@gmail.com" }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await post()).status).toBe(401);
  expect((await post()).status).toBe(502);
  expect(fetchMock).toHaveBeenCalledTimes(6);
});

it("does not consume a challenge when rate limited", async () => {
  const { ServiceError } = await import("@/backend/errors/service-error");
  vi.mocked(assertRateLimit).mockRejectedValue(new ServiceError("RATE_LIMITED", 429, "limited"));
  expect((await post()).status).toBe(429);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(redisCommand).not.toHaveBeenCalled();
});

it("gives a mistyped code another try in v1 mode, but never a used one", async () => {
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1");
  vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "p".repeat(32));
  fetchMock.mockResolvedValueOnce(Response.json({ code: "CODE_INVALID" }, { status: 401 }));
  vi.mocked(redisCommand).mockResolvedValueOnce(stored).mockResolvedValueOnce("OK");
  const response = await post();
  expect(response.status).toBe(422);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(redisCommand).toHaveBeenNthCalledWith(2, ["SET", key, stored, "NX", "EX", 600]);
});

it("shows the shop its mark of a known browser and keeps the one it issues", async () => {
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1"); vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "p".repeat(32));
  const mark = (digit: string) => "1800000000." + digit.repeat(64);
  const answer = issued(); answer.headers.append("set-cookie", `cabinet_email_device=${mark("b")}; HttpOnly`);
  fetchMock.mockResolvedValueOnce(answer).mockResolvedValueOnce(Response.json({ id: 12, email: "firstlast@gmail.com" }));
  vi.mocked(redisCommand).mockResolvedValueOnce(stored).mockResolvedValue("OK");
  const response = await post(undefined, { cookie: `${cookie}; __Host-cleanpay-v1-known=${mark("c")}; other=1` });
  expect(response.status).toBe(204);
  expect(new Headers(fetchMock.mock.calls[0][1].headers).get("cookie")).toBe("cabinet_email_device=" + mark("c"));
  expect(response.headers.getSetCookie().find(value => value.startsWith("__Host-cleanpay-v1-known="))).toMatch(new RegExp(`${mark("b")}.*HttpOnly`, "u"));
  fetchMock.mockReset().mockResolvedValueOnce(new Response(null, { status: 400 }));
  vi.mocked(redisCommand).mockResolvedValueOnce(stored);
  await post(undefined, { cookie: `${cookie}; __Host-cleanpay-v1-known=x\ty` });
  expect(new Headers(fetchMock.mock.calls[0][1].headers).get("cookie")).toBeNull();
});
