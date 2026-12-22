import { headers } from "next/headers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { redisCommand } from "@/backend/cache/redis";
import {
  createNativeSession, loadNativeSession, nativeOrigin, refreshNativeSession,
} from "@/backend/integrations/remnashop/native-cabinet-session";
import { nativeFetch } from "@/backend/integrations/remnashop/native-fetch";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const redis = new Map<string, string>();
const upstream = vi.fn();
const start = new Date("2026-12-22T10:00:00Z").getTime();
const minute = 60_000;

function renewed(refresh = "refresh-2", body: object = { access_token: "access-2", expires_in: 900 }) {
  const values = new Headers();
  values.append("set-cookie", `cabinet_refresh_token=${refresh}; HttpOnly`);
  values.append("set-cookie", "cabinet_csrf_token=csrf-2");
  return Response.json(body, { headers: values });
}
const paths = () => upstream.mock.calls.map(call => new URL(String(call[0])).pathname);

beforeEach(() => {
  vi.useFakeTimers({ now: start }); redis.clear(); upstream.mockReset(); vi.stubGlobal("fetch", upstream);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1"); vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", "https://shop.test");
  vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "p".repeat(32));
  vi.mocked(headers).mockReset().mockRejectedValue(new Error("outside a request"));
  vi.mocked(redisCommand).mockReset().mockImplementation(async command => {
    const [name, key, value] = command.map(String);
    if (name === "SET") { redis.set(key, value); return "OK"; }
    if (name === "GET") return redis.get(key) ?? null;
    if (name === "EVAL") {
      const [, , , target, before, after] = command.map(String);
      if (redis.get(target) !== before) return 0;
      if (after) redis.set(target, after); else redis.delete(target);
      return 1;
    }
    throw new Error("unexpected " + name);
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function session() {
  const saved = await createNativeSession(nativeOrigin(), {
    accessToken: "access-1", refresh: "refresh-1", csrf: "csrf-1", userId: 2, canonicalEmail: null }, 900);
  return saved!.handle;
}

it("renews an ending access token once for several simultaneous requests", async () => {
  const handle = await session();
  expect((await loadNativeSession(nativeOrigin(), handle))?.accessToken).toBe("access-1");
  expect(upstream).not.toHaveBeenCalled();
  vi.setSystemTime(start + 14.5 * minute);
  upstream.mockImplementation(async () => { await new Promise(resolve => { setTimeout(resolve, 250); }); return renewed(); });
  const loads = Promise.all([1, 2, 3].map(() => loadNativeSession(nativeOrigin(), handle)));
  await vi.advanceTimersByTimeAsync(1000);
  expect((await loads).map(item => item?.accessToken)).toEqual(["access-2", "access-2", "access-2"]);
  expect(paths()).toEqual(["/api/v1/auth/refresh"]);
});

it("keeps the customer signed in through a shop restart", async () => {
  const handle = await session();
  vi.setSystemTime(start + 14.5 * minute);
  upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect((await loadNativeSession(nativeOrigin(), handle))?.accessToken).toBe("access-1");
  vi.setSystemTime(start + 20 * minute);
  upstream.mockRejectedValueOnce(new Error("connection refused"));
  expect(await loadNativeSession(nativeOrigin(), handle)).toBeNull();
  upstream.mockResolvedValueOnce(renewed());
  expect((await loadNativeSession(nativeOrigin(), handle))?.accessToken).toBe("access-2");
  expect(paths()).not.toContain("/api/v1/auth/logout");
});

it("ends the session when the shop has revoked it", async () => {
  const handle = await session();
  vi.setSystemTime(start + 20 * minute);
  upstream.mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await loadNativeSession(nativeOrigin(), handle)).toBeNull();
  expect(redis.size).toBe(0);
});

it.each([
  ["the same token again", () => renewed("refresh-1")], ["a broken body", () => renewed("refresh-2", { nope: 1 })],
])("drops the session and revokes the credential after %s", async (_name, answer) => {
  const handle = await session();
  vi.setSystemTime(start + 20 * minute);
  upstream.mockResolvedValueOnce(answer()).mockRejectedValueOnce(new Error("logout lost"));
  expect(await refreshNativeSession(nativeOrigin(), handle)).toBe("upstream-error");
  expect(redis.size).toBe(0);
  expect(paths().at(-1)).toBe("/api/v1/auth/logout");
});

it("does not wait forever for a renewal another process abandoned", async () => {
  const handle = await session();
  const [key] = redis.keys();
  redis.set(key, "refreshing:abandoned");
  const load = loadNativeSession(nativeOrigin(), handle);
  await vi.advanceTimersByTimeAsync(7000);
  expect(await load).toBeNull();
  expect(upstream).not.toHaveBeenCalled();
});

it("stays closed when Redis fails or the marker is gone in the middle of a renewal", async () => {
  const handle = await session();
  vi.setSystemTime(start + 20 * minute);
  upstream.mockImplementationOnce(async () => { redis.clear(); return new Response(null, { status: 503 }); })
    .mockResolvedValue(new Response(null, { status: 204 }));
  expect(await refreshNativeSession(nativeOrigin(), handle)).toBe("upstream-error");
  expect(redis.size).toBe(0);
  const next = await session();
  vi.setSystemTime(start + 60 * minute);
  upstream.mockImplementationOnce(async () => {
    vi.mocked(redisCommand).mockRejectedValue(new Error("redis down")); throw new Error("reset");
  });
  expect(await refreshNativeSession(nativeOrigin(), next)).toBe("upstream-error");
});

it("refuses malformed handles, lifetimes and origins", async () => {
  expect(await loadNativeSession(nativeOrigin(), "x")).toBeNull();
  expect(await refreshNativeSession(nativeOrigin(), "x")).toBe("missing");
  expect(await refreshNativeSession(nativeOrigin(), "0".repeat(64))).toBe("missing");
  await expect(createNativeSession(nativeOrigin(), {
    accessToken: "a", refresh: "r", csrf: "c", userId: 2, canonicalEmail: null }, 0)).rejects.toThrow("lifetime");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", "http://shop.test");
  expect(() => nativeOrigin()).toThrow("origin");
});

it("vouches for the customer's own address, and only with the secret", async () => {
  vi.mocked(headers).mockResolvedValue(new Headers({ "x-forwarded-for": "203.0.113.7", "user-agent": "Phone" }) as never);
  upstream.mockImplementation(async () => new Response(null, { status: 204 }));
  const sent = () => new Headers(upstream.mock.calls.at(-1)![1].headers);
  await nativeFetch(new URL("https://shop.test/a"), { method: "POST", headers: { "x-csrf-token": "c" } });
  expect(sent().get("x-cabinet-proxy-secret")).toBe("p".repeat(32));
  expect(sent().get("user-agent")).toBe("Phone");
  expect(sent().get("x-csrf-token")).toBe("c");
  vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "");
  await nativeFetch(new URL("https://shop.test/a"));
  expect(sent().get("x-cabinet-proxy-secret")).toBeNull();
});
