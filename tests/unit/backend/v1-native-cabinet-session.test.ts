import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";
import { POST as verify } from "@/app/auth/v1/email/verify/route";
import { POST as profile, PATCH as refresh, DELETE as logout } from "@/app/auth/v1/session/route";
import { redisCommand } from "@/backend/cache/redis";
import { createNativeSession, loadNativeSession } from "@/backend/integrations/remnashop/native-cabinet-session";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", () => ({ assertRateLimit: vi.fn() }));
vi.mock("@/backend/config/env", () => ({
  getEnv: () => ({ publicAppUrl: "https://app.test",
    webRefreshKeyring: { primary: { id: "fixture", secret: "test-only-key-for-encryption" }, previous: [] } }),
}));

const fetchMock = vi.fn();
const storage = new Map<string, string>();
const native = new URL("https://native.test");
const proof = "a".repeat(64);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const key = (s: string) => "clean-pay:v1:cabinet-session:" + digest(s);
const attemptKey = "clean-pay:v1:email-attempt:" + digest(proof);
const source = { accessToken: "fixture.access.jwt", refresh: "fixture-refresh", csrf: "fixture-csrf",
  userId: 7, canonicalEmail: "a@example.test" };

function issued() {
  const headers = new Headers();
  headers.append("set-cookie", "cabinet_refresh_token=fixture-refresh; Secure; HttpOnly");
  headers.append("set-cookie", "cabinet_csrf_token=fixture-csrf; Secure");
  return Response.json({ access_token: "fixture.access.jwt", expires_in: 900 }, { headers });
}

function send(handler: typeof profile, handle?: string, origin = "https://app.test", method = "POST") {
  return handler(new Request("https://app.test/auth/v1/session", { method, headers: {
    origin, cookie: handle ? "__Host-cleanpay-v1-session=" + handle : "", authorization: "Bearer client",
  } }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE", "true");
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION", "true");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", native.origin);
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_REFRESH", undefined);
  storage.clear();
  vi.mocked(redisCommand).mockImplementation(async (args) => {
    const [command, k, v] = args;
    if (command === "EVAL") {
      const [, script, count, target, previous, next] = args;
      expect(script).toContain('"KEEPTTL"');
      expect(count).toBe(1);
      const entry = String(target);
      if (storage.get(entry) !== previous) return 0;
      if (next === "") storage.delete(entry);
      else storage.set(entry, String(next));
      return 1;
    }
    const name = String(k);
    if (command === "SET") {
      if (storage.has(name)) return null;
      storage.set(name, String(v));
      return "OK";
    }
    const result = storage.get(name) ?? null;
    if (command === "GETDEL") storage.delete(name);
    return result;
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("stores encrypted credentials and returns only an opaque native cookie after verified identity", async () => {
  storage.set(attemptKey, JSON.stringify({ email: source.canonicalEmail, canonical: source.canonicalEmail }));
  fetchMock.mockResolvedValueOnce(issued()).mockResolvedValueOnce(Response.json({ id: 7, email: source.canonicalEmail }));
  const r = await verify(new Request("https://app.test/auth/v1/email/verify", {
    method: "POST", headers: { origin: "https://app.test", "content-type": "application/json",
      cookie: "__Host-cleanpay-v1-attempt=" + proof }, body: JSON.stringify({ code: "123456" }),
  }));
  expect(r.status).toBe(204);
  const local = r.cookies.get("__Host-cleanpay-v1-session")!;
  expect(local.value).toMatch(/^[a-f0-9]{64}$/u);
  expect(local).toMatchObject({ httpOnly: true, secure: true, sameSite: "strict", maxAge: 900 });
  expect(r.headers.getSetCookie().join()).not.toContain("fixture");
  expect(storage.get(key(local.value))).toMatch(/^v2\./u);
  expect(storage.get(key(local.value))).not.toContain(source.accessToken);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(isPublicPath("/auth/v1/session")).toBe(true);
  expect(isPublicPath("/auth/v1/session/other")).toBe(false);
});

it("binds ciphertext to its handle and origin, and rejects expiry", async () => {
  vi.useFakeTimers();
  const saved = (await createNativeSession(native, source, 10))!;
  expect((await loadNativeSession(native, saved.handle))?.userId).toBe(7);
  expect(await loadNativeSession(new URL("https://other.test"), saved.handle)).toBeNull();
  const foreign = "b".repeat(64);
  storage.set(key(foreign), storage.get(key(saved.handle))!);
  expect(await loadNativeSession(native, foreign)).toBeNull();
  vi.advanceTimersByTime(10_001);
  expect(await loadNativeSession(native, saved.handle)).toBeNull();
});

it("uses the bound token only and refuses an unexpected profile", async () => {
  const saved = (await createNativeSession(native, source, 100))!;
  fetchMock.mockResolvedValueOnce(Response.json({ id: 7, email: source.canonicalEmail, role: "irrelevant" }))
    .mockResolvedValueOnce(Response.json({ id: 8, email: source.canonicalEmail }));
  const good = await send(profile, saved.handle);
  expect(good.status).toBe(200);
  expect(await good.json()).toEqual({ id: 7, email: source.canonicalEmail });
  expect(fetchMock.mock.calls[0][1].headers).toEqual({ authorization: "Bearer fixture.access.jwt" });
  expect((await send(profile, saved.handle)).status).toBe(401);
});

it("invalidates only once, separates legacy cookies and fails closed before touching Redis", async () => {
  const saved = (await createNativeSession(native, source, 100))!;
  vi.mocked(redisCommand).mockClear();
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION", undefined);
  expect((await send(profile, saved.handle)).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION", "true");
  expect((await send(logout, saved.handle, "https://foreign.test", "DELETE")).status).toBe(403);
  expect(redisCommand).not.toHaveBeenCalled();
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const result = await Promise.all([send(logout, saved.handle, "https://app.test", "DELETE"),
    send(logout, saved.handle, "https://app.test", "DELETE")]);
  expect(result.map((v) => v.status)).toEqual([204, 204]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect((await send(profile, saved.handle)).status).toBe(401);
});


it("gates refresh, checks request origin, and avoids rotation before the refresh window", async () => {
  expect((await send(refresh)).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_REFRESH", "true");
  const saved = (await createNativeSession(native, source, 900))!;
  expect(saved.seconds).toBe(3600);
  expect((await send(refresh, saved.handle, "https://foreign.test", "PATCH")).status).toBe(403);
  const response = await send(refresh, saved.handle, "https://app.test", "PATCH");
  expect(response.status).toBe(204);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
});

function rotated() {
  const headers = new Headers();
  headers.append("set-cookie", "cabinet_refresh_token=next-refresh; Secure; HttpOnly");
  headers.append("set-cookie", "cabinet_csrf_token=next-csrf; Secure");
  headers.append("set-cookie", "dashboard_refresh_token=ignore-me; Secure; HttpOnly");
  return Response.json({ access_token: "next.access.jwt", expires_in: 900 }, { headers });
}

function rotate(handle: string) {
  return send(refresh, handle, "https://app.test", "PATCH");
}

it("rotates once after access expiry, without extending deadline or returning cookies", async () => {
  vi.useFakeTimers();
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_REFRESH", "true");
  const saved = (await createNativeSession(native, source, 1))!;
  const start = Date.now();
  vi.advanceTimersByTime(2000);
  const unauthorized = await send(profile, saved.handle);
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.getSetCookie()).toEqual([]);
  let release!: (response: Response) => void;
  let entered!: () => void;
  const inFlight = new Promise<void>((resolve) => { entered = resolve; });
  fetchMock.mockImplementationOnce(() => {
    entered();
    return new Promise<Response>((resolve) => { release = resolve; });
  });
  const first = rotate(saved.handle);
  await inFlight;
  expect((await rotate(saved.handle)).status).toBe(409);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0].pathname).toBe("/api/v1/auth/refresh");
  expect(fetchMock.mock.calls[0][1].headers).toEqual({
    cookie: "cabinet_refresh_token=fixture-refresh; cabinet_csrf_token=fixture-csrf",
    "x-csrf-token": "fixture-csrf",
  });
  release(rotated());
  const response = await first;
  expect(response.status).toBe(204);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await loadNativeSession(native, saved.handle)).toMatchObject({
    userId: 7, canonicalEmail: source.canonicalEmail, accessToken: "next.access.jwt",
    refresh: "next-refresh", csrf: "next-csrf", deadline: start + 3600000,
  });
  expect(storage.get(key(saved.handle))).not.toContain("next-refresh");
});

it("does not restore a logged-out session if upstream returns rotated tokens later", async () => {
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_REFRESH", "true");
  const saved = (await createNativeSession(native, source, 25))!;
  let release!: (response: Response) => void;
  let entered!: () => void;
  const inFlight = new Promise<void>((resolve) => { entered = resolve; });
  fetchMock.mockImplementationOnce(() => {
    entered();
    return new Promise<Response>((resolve) => { release = resolve; });
  }).mockResolvedValueOnce(new Response(null, { status: 204 }));
  const pending = rotate(saved.handle);
  await inFlight;
  expect((await send(logout, saved.handle, "https://app.test", "DELETE")).status).toBe(204);
  expect(storage.has(key(saved.handle))).toBe(false);
  release(rotated());
  expect((await pending).status).toBe(401);
  expect(storage.has(key(saved.handle))).toBe(false);
  expect(fetchMock.mock.calls[1][0].pathname).toBe("/api/v1/auth/logout");
  expect(fetchMock.mock.calls[1][1].headers["x-csrf-token"]).toBe("next-csrf");
});

it("discards the reservation rather than retrying a token after an uncertain rotation", async () => {
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_REFRESH", "true");
  const saved = (await createNativeSession(native, source, 25))!;
  fetchMock.mockRejectedValueOnce(new Error("provider timed out"))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await rotate(saved.handle)).status).toBe(502);
  expect(storage.has(key(saved.handle))).toBe(false);
  expect((await rotate(saved.handle)).status).toBe(401);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
