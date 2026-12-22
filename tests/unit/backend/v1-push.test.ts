import { beforeEach, expect, it, vi } from "vitest";

import { POST as remove } from "@/app/auth/v1/session/push/remove/route";
import { POST as save } from "@/app/auth/v1/session/push/save/route";
import { POST as setup } from "@/app/auth/v1/session/push/setup/route";
import { redisCommand } from "@/backend/cache/redis";
import { createNativeSession, nativeSessionCookie } from "@/backend/integrations/remnashop/native-cabinet-session";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", () => ({ assertRateLimit: vi.fn() }));

const origin = new URL("https://shop.test");
const redis = new Map<string, string>();
const upstream = vi.fn();
let handle: string;
const post = (route: (request: Request) => Promise<Response>, body: object = {}, from = "https://pay.test") =>
  route(new Request("https://pay.test/x", { method: "POST", body: JSON.stringify(body), headers: {
    origin: from, "content-type": "application/json", cookie: `${nativeSessionCookie}=${handle}` } }));
const sent = () => upstream.mock.calls.map(([url, init]) =>
  [init.method, String(url).replace("https://shop.test/api/v1/notifications/me", ""), JSON.parse(init.body ?? "null")]);
const key = "B" + "x".repeat(86);
const endpoint = "https://fcm.googleapis.com/fcm/send/abc";
const device = { endpoint, p256dh: key, auth: "a".repeat(22) };

beforeEach(async () => {
  redis.clear(); upstream.mockReset(); vi.stubGlobal("fetch", upstream);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1"); vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://pay.test");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", origin.origin); vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "p".repeat(32));
  vi.mocked(redisCommand).mockImplementation(async ([name, id, value]) => {
    if (name === "SET") { redis.set(String(id), String(value)); return "OK"; }
    return name === "GET" ? redis.get(String(id)) ?? null : null;
  });
  handle = (await createNativeSession(origin, { accessToken: "a.b.c", refresh: "r", csrf: "c", userId: 7, canonicalEmail: null }, 900))!.handle;
});

it("hands out the shop's key, also when there is none", async () => {
  upstream.mockResolvedValueOnce(Response.json({ public_key: key })).mockResolvedValueOnce(Response.json({ public_key: null }));
  expect(await (await post(setup)).json()).toEqual({ public_key: key });
  expect(await (await post(setup)).json()).toEqual({ public_key: null });
});

it("registers a device and names a refused push service", async () => {
  upstream.mockResolvedValueOnce(Response.json({ id: 1 }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ code: "PUSH_ENDPOINT_NOT_ALLOWED" }, { status: 400 }));
  expect((await post(save, device)).status).toBe(204);
  expect(sent()).toEqual([["POST", "/push-subscriptions", { endpoint, keys: { p256dh: key, auth: device.auth } }]]);
  expect(await (await post(save, device)).json()).toEqual({ code: "PUSH_ENDPOINT_NOT_ALLOWED" });
});

it("removes only this device, by the shop's own number", async () => {
  const items = [{ id: 4, endpoint: endpoint + "other" }, { id: 5, endpoint }];
  upstream.mockResolvedValueOnce(Response.json({ items, total: 2 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await post(remove, { endpoint })).status).toBe(204);
  expect(sent()).toEqual([["GET", "/push-subscriptions", null], ["DELETE", "/push-subscriptions/5", null]]);
  upstream.mockReset().mockResolvedValueOnce(Response.json({ items: [], total: 0 }));
  expect((await post(remove, { endpoint })).status).toBe(204);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("asks the shop nothing for bad input, another site or the fork mode", async () => {
  expect((await post(save, { ...device, endpoint: "http://fcm.googleapis.com/x" })).status).toBe(400);
  expect((await post(save, { ...device, p256dh: "short" })).status).toBe(400);
  expect((await post(save, device, "https://evil.test")).status).toBe(403);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "");
  expect((await post(save, device)).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
});
