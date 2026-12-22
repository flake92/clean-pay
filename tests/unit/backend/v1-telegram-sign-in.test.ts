import { beforeEach, expect, it, vi } from "vitest";

import { POST as check } from "@/app/auth/v1/telegram/check/route";
import { POST as miniapp } from "@/app/auth/v1/telegram/miniapp/route";
import { POST as start } from "@/app/auth/v1/telegram/start/route";
import { redisCommand } from "@/backend/cache/redis";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", () => ({ assertRateLimit: vi.fn() }));

const redis = new Map<string, string>();
const upstream = vi.fn();
const cookieName = "__Host-cleanpay-v1-telegram-login";
const botUrl = "https://t.me/shop_bot?start=webauth_tok-1";
const post = (handler: (request: Request) => Promise<Response>, body: object = {}, headers: Record<string, string> = {}) =>
  handler(new Request("https://pay.test/x", { method: "POST", body: JSON.stringify(body),
    headers: { origin: "https://pay.test", "content-type": "application/json", ...headers } }));
const deeplink = (url = botUrl, binding = "deeplink_binding=bind; Path=/; HttpOnly") =>
  Response.json({ bot_url: url, token: "tok-1", expires_in: 300 }, { headers: { "set-cookie": binding } });
function signedIn(body: object) {
  const headers = new Headers();
  headers.append("set-cookie", "cabinet_refresh_token=refresh; HttpOnly");
  headers.append("set-cookie", "cabinet_csrf_token=csrf");
  return Response.json(body, { headers });
}
const access = { access_token: "a.b.c", expires_in: 900 };

beforeEach(() => {
  redis.clear(); upstream.mockReset(); vi.stubGlobal("fetch", upstream);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1"); vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://pay.test");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", "https://shop.test"); vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "p".repeat(32));
  vi.mocked(redisCommand).mockImplementation(async ([name, key, value]) => {
    if (name === "SET") { redis.set(String(key), String(value)); return "OK"; }
    if (name === "GET") return redis.get(String(key)) ?? null;
    if (name === "DEL") return Number(redis.delete(String(key)));
    return null;
  });
});

async function started() {
  upstream.mockResolvedValueOnce(deeplink());
  const response = await post(start);
  expect(await response.json()).toEqual({ bot_url: botUrl, expires_in: 300 });
  return response.headers.getSetCookie()[0].split(";")[0];
}

it("signs in the browser that asked, once the bot has the answer", async () => {
  const cookie = await started();
  expect(JSON.parse(upstream.mock.calls[0][1].body)).toEqual({ confirm_in_bot: true });
  upstream.mockResolvedValueOnce(Response.json({ session: null }));
  expect((await post(check, {}, { cookie })).status).toBe(202);
  upstream.mockResolvedValueOnce(signedIn({ session: access })).mockResolvedValueOnce(Response.json({ id: 4, email: null }));
  const done = await post(check, {}, { cookie });
  expect(done.status).toBe(204);
  expect(upstream.mock.calls[1][1].headers.cookie ?? new Headers(upstream.mock.calls[1][1].headers).get("cookie")).toBe("deeplink_binding=bind");
  expect(done.headers.getSetCookie().join("\n")).toContain("__Host-cleanpay-v1-session=");
  expect(done.headers.getSetCookie().join("\n")).not.toMatch(/refresh|a\.b\.c/u);
  expect((await post(check, {}, { cookie })).status).toBe(401);
});

it("keeps neither the binding nor the token in the browser", async () => {
  const cookie = await started();
  expect(cookie).toMatch(new RegExp(`^${cookieName}=[a-f0-9]{64}$`, "u"));
  expect((await post(check)).status).toBe(401);
  expect((await post(check, {}, { cookie: `${cookieName}=${"0".repeat(64)}` })).status).toBe(401);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("waits through an outage and stops at a refusal", async () => {
  const cookie = await started();
  upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect((await post(check, {}, { cookie })).status).toBe(202);
  upstream.mockResolvedValueOnce(Response.json({ code: "DEEPLINK_EXPIRED" }, { status: 401 }));
  expect((await post(check, {}, { cookie })).status).toBe(401);
  expect(redis.size).toBe(0);
});

it.each([deeplink("https://evil.test/shop_bot?start=webauth_tok-1"), deeplink(botUrl, "other=1")])(
  "never passes on a foreign link or an unbound sign-in", async answer => {
    upstream.mockResolvedValueOnce(answer);
    expect((await post(start)).status).toBeGreaterThanOrEqual(500);
    expect(redis.size).toBe(0);
  });

it("signs in from the Mini App and revokes a session it could not keep", async () => {
  upstream.mockResolvedValueOnce(signedIn(access)).mockResolvedValueOnce(Response.json({ id: 4, email: "Vera@example.test" }));
  expect((await post(miniapp, { init_data: "user=1&hash=2" })).status).toBe(204);
  upstream.mockResolvedValueOnce(signedIn(access)).mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await post(miniapp, { init_data: "user=1&hash=2" })).status).toBe(502);
  expect(String(upstream.mock.calls.at(-1)![0])).toBe("https://shop.test/api/v1/auth/logout");
});

it("exists only in v1 mode and only for the site itself", async () => {
  expect((await post(start, {}, { origin: "https://evil.test" })).status).toBe(403);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "");
  for (const handler of [start, check, miniapp]) expect((await post(handler)).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
});
