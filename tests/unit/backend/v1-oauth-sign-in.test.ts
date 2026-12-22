import { beforeEach, expect, it, vi } from "vitest";

import { POST as callback } from "@/app/auth/v1/oauth/[provider]/callback/route";
import { POST as start } from "@/app/auth/v1/oauth/[provider]/start/route";
import { redisCommand } from "@/backend/cache/redis";
import { readEnabledOAuthProviders } from "@/shared/auth/oauth-providers";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", () => ({ assertRateLimit: vi.fn() }));

const redis = new Map<string, string>();
const upstream = vi.fn();
const google = "https://accounts.google.com/o/oauth2/v2/auth?client_id=1&state=st";
const post = (handler: typeof start, provider: string, body: object = {}, headers: Record<string, string> = {}) =>
  handler(new Request("https://pay.test/x", { method: "POST", body: JSON.stringify(body),
    headers: { origin: "https://pay.test", "content-type": "application/json", ...headers } }),
  { params: Promise.resolve({ provider }) });
const authorize = (url = google, binding = "oauth_binding=bind; Path=/; HttpOnly") =>
  Response.json({ url }, { headers: { "set-cookie": binding } });
function signedIn() {
  const headers = new Headers();
  headers.append("set-cookie", "cabinet_refresh_token=refresh; HttpOnly");
  headers.append("set-cookie", "cabinet_csrf_token=csrf");
  return Response.json({ access_token: "a.b.c", expires_in: 900, id: 4, login: null, role: 1 }, { headers });
}
const answer = { code: "c", state: "st" };

beforeEach(() => {
  redis.clear(); upstream.mockReset(); vi.stubGlobal("fetch", upstream);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1"); vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://pay.test");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", "https://shop.test"); vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "p".repeat(32));
  vi.mocked(redisCommand).mockImplementation(async ([name, key, value]) => {
    if (name === "SET") { redis.set(String(key), String(value)); return "OK"; }
    if (name === "GETDEL") { const kept = redis.get(String(key)) ?? null; redis.delete(String(key)); return kept; }
    return null;
  });
});

async function started() {
  upstream.mockResolvedValueOnce(authorize());
  const response = await post(start, "google");
  expect(await response.json()).toEqual({ url: google });
  return response.headers.getSetCookie()[0].split(";")[0];
}

it("signs in the browser that asked, once", async () => {
  const cookie = await started();
  expect(JSON.parse(upstream.mock.calls[0][1].body)).toEqual({ audience: "cabinet" });
  upstream.mockResolvedValueOnce(signedIn()).mockResolvedValueOnce(Response.json({ id: 4, email: null }));
  const done = await post(callback, "google", answer, { cookie });
  expect(done.status).toBe(204);
  expect(String(upstream.mock.calls[1][0])).toBe("https://shop.test/api/v1/auth/oauth/google/callback");
  expect(new Headers(upstream.mock.calls[1][1].headers).get("cookie")).toBe("oauth_binding=bind");
  expect(done.headers.getSetCookie().join("\n")).toContain("__Host-cleanpay-v1-session=");
  expect(done.headers.getSetCookie().join("\n")).not.toMatch(/refresh|a\.b\.c|bind/u);
  expect((await post(callback, "google", answer, { cookie })).status).toBe(401);
});

it("refuses a sign-in started elsewhere, with another provider, or by the shop", async () => {
  expect((await post(callback, "google", answer)).status).toBe(401);
  expect((await post(callback, "yandex", answer, { cookie: await started() })).status).toBe(401);
  const cookie = await started();
  upstream.mockResolvedValueOnce(Response.json({ code: "OAUTH_STATE_INVALID" }, { status: 401 }));
  expect((await post(callback, "google", answer, { cookie })).status).toBe(401);
  expect(redis.size).toBe(0);
});

it.each([authorize("https://evil.test/o/oauth2/v2/auth"), authorize("https://accounts.google.com/other"), authorize(google, "other=1")])(
  "never passes on a foreign page or an unbound sign-in", async reply => {
    upstream.mockResolvedValueOnce(reply);
    expect((await post(start, "google")).status).toBe(502);
    expect(redis.size).toBe(0);
  });

it("exists only in v1 mode, for the site itself and for known providers", async () => {
  expect((await post(start, "github")).status).toBe(404);
  expect((await post(start, "google", {}, { origin: "https://evil.test" })).status).toBe(403);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "");
  for (const handler of [start, callback]) expect((await post(handler, "google")).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
});

it("shows only what the shop has switched on", () => {
  expect(readEnabledOAuthProviders({ oauth: ["YANDEX", "GOOGLE", "GITHUB", 3] })).toEqual(["google", "yandex"]);
  for (const methods of [null, {}, { oauth: "GOOGLE" }]) expect(readEnabledOAuthProviders(methods)).toEqual([]);
});
