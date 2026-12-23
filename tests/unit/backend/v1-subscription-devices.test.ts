import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as list } from "@/app/auth/v1/session/subscriptions/devices/route";
import { redisCommand } from "@/backend/cache/redis";
import { createNativeSession, loadNativeSession } from "@/backend/integrations/remnashop/native-cabinet-session";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/config/env", () => ({
  getEnv: () => ({ publicAppUrl: "https://app.test",
    webRefreshKeyring: { primary: { id: "fixture", secret: "synthetic-encryption-key" }, previous: [] } }),
}));

const transport = vi.fn(), store = new Map<string, string>();
const upstreamOrigin = new URL("https://upstream.test");
const fixture = { accessToken: "fixture.access.jwt", refresh: "fixture-refresh", csrf: "fixture-csrf",
  userId: 17, canonicalEmail: "fixture@example.test" };
const path = "/auth/v1/session/subscriptions/devices";
const dates = { created_at: "2026-02-01T10:20:30.000001Z", last_fetched_at: "2026-02-01T10:20:31.123456Z" };
const row = { ...dates, hwid: "device-1", name: "One", platform: "Windows", user_agent: "private-fixture" };

function invoke(handle?: string, query = "subscription_id=81", origin = "https://app.test", body?: string) {
  return list(new Request("https://app.test" + path + "?" + query, {
    method: "POST", body,
    headers: { origin, authorization: "Bearer browser-supplied",
      cookie: handle ? "__Host-cleanpay-v1-session=" + handle : "access_token=legacy" },
  }));
}

beforeEach(() => {
  vi.resetAllMocks(); store.clear();
  vi.stubGlobal("fetch", transport);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE", "true");
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION", "true");
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_DEVICES", "true");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", upstreamOrigin.origin);
  vi.mocked(redisCommand).mockImplementation(async parts => {
    const [op, k, v] = parts; const key = String(k);
    if (op === "SET") { store.set(key, String(v)); return "OK"; }
    const value = store.get(key) ?? null;
    if (op === "GETDEL") store.delete(key);
    return value;
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("requires the nonproduction feature, trusted source and native session", async () => {
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_DEVICES", undefined);
  expect((await invoke()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_DEVICES", "true");
  expect((await invoke(undefined, "subscription_id=81", "https://external.test")).status).toBe(403);
  expect((await invoke()).status).toBe(401);
  vi.stubEnv("NODE_ENV", "production");
  expect((await invoke("a".repeat(64))).status).toBe(404);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath(path)).toBe(true);
  expect(isPublicPath(path + "/remove")).toBe(false);
});

it("validates the unique positive native ID before any upstream read", async () => {
  const session = (await createNativeSession(upstreamOrigin, fixture, 30))!;
  for (const q of ["", "subscription_id=0", "subscription_id=-1", "subscription_id=2147483648",
    "subscription_id=81&subscription_id=82", "subscription_id=%2F..", "subscription_id=81&token=x"]) {
    expect((await invoke(session.handle, q)).status).toBe(400);
  }
  expect((await invoke(session.handle, "subscription_id=81", "https://app.test", "{}")).status).toBe(400);
  expect(transport).not.toHaveBeenCalled();
});

it("accepts the empty stream used by browser POST but rejects any payload bytes", async () => {
  const session = (await createNativeSession(upstreamOrigin, fixture, 30))!;
  const url = "https://app.test" + path + "?subscription_id=81";
  const headers = { origin: "https://app.test", cookie: "__Host-cleanpay-v1-session=" + session.handle };
  const empty = new Request(url, { method: "POST", headers, body: "" });
  expect(empty.body).not.toBeNull();
  transport.mockResolvedValueOnce(Response.json({ items: [row], total: 1 }));
  expect((await list(empty)).status).toBe(200);
  const notEmpty = new Request(url, { method: "POST", headers, body: " " });
  expect((await list(notEmpty)).status).toBe(400);
  expect(transport).toHaveBeenCalledTimes(1);
});

it("reads only /me with the stored bearer and returns the device id its buttons need, but no user agent, account data or cookies", async () => {
  const session = (await createNativeSession(upstreamOrigin, fixture, 30))!;
  transport.mockResolvedValueOnce(Response.json({items: [{ ...row, account: "private" }], total: 1},
    { headers: { "set-cookie": "upstream=private" } }));
  const r = await invoke(session.handle);
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(r.headers.getSetCookie()).toEqual([]);
  expect(await r.json()).toEqual({items:[{...dates, hwid:"device-1", name:"One",platform:"Windows",os_version:null,device_model:null,app:null}],total:1});
  const [url, init] = transport.mock.calls[0];
  expect(String(url)).toBe("https://upstream.test/api/v1/subscriptions/me/81/devices");
  expect(init).toMatchObject({method:"GET",redirect:"error",headers:{authorization:"Bearer fixture.access.jwt"}});
  expect(init.body).toBeUndefined();
});

it("hides ownership denial and rejects malformed, repeated or oversized upstream records", async () => {
  const session = (await createNativeSession(upstreamOrigin, fixture, 30))!;
  for (const code of [400, 403, 404]) {
    transport.mockResolvedValueOnce(new Response("private", { status: code }));
    const r = await invoke(session.handle);
    expect(r.status).toBe(404);
    expect(await r.text()).toBe("");
  }
  for (const data of [{items:[row],total:2},{items:[row,row],total:2},
    {items:[{...row,created_at:"invalid"}],total:1},{items:[],total:0,private:"x".repeat(70000)}]) {
    transport.mockResolvedValueOnce(Response.json(data));
    expect((await invoke(session.handle)).status).toBe(502);
  }
  transport.mockResolvedValueOnce(Response.json({items:[],total:0}));
  expect(await (await invoke(session.handle)).json()).toEqual({items:[],total:0});
});

it("discards the response when the native session was removed during transport", async () => {
  const session = (await createNativeSession(upstreamOrigin, fixture, 30))!;
  transport.mockImplementationOnce(async () => {
    await loadNativeSession(upstreamOrigin, session.handle, true);
    return Response.json({items:[row],total:1});
  });
  const result = await invoke(session.handle);
  expect(result.status).toBe(401);
  expect(await result.text()).toBe("");
});
