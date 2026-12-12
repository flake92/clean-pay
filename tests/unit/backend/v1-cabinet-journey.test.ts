import { POST as requestCode } from "@/app/auth/v1/email/request-code/route";
import { POST as subscriptions } from "@/app/auth/v1/session/subscriptions/route";
import { POST as transactions } from "@/app/auth/v1/session/transactions/route";
import { POST as catalog } from "@/app/auth/v1/session/catalog/route";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as verify } from "@/app/auth/v1/email/verify/route";
import { POST as profile, DELETE as logout } from "@/app/auth/v1/session/route";
import { redisCommand } from "@/backend/cache/redis";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", () => ({ assertRateLimit: vi.fn() }));
vi.mock("@/backend/config/env", () => ({
  getEnv: () => ({ publicAppUrl: "https://app.test",
    webRefreshKeyring: { primary: { id: "fixture", secret: "test-only-key-for-encryption" }, previous: [] } }),
}));

const fetchMock = vi.fn();
const storage = new Map<string, string>();
const native = new URL("https://native.test");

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



it("keeps two signed-in cabinets separate across reads and logs out only one", async () => {
  vi.stubEnv("CLEAN_PAY_V1_BASE_CATALOG", "true");
  vi.stubEnv("CLEAN_PAY_V1_PAYMENT_HISTORY", "true");
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_LIST", "true");
  const people = [{ id: 11, email: "alpha@example.test" }, { id: 22, email: "beta@example.test" }];
  const token = (id: number) => "fixture.account." + id;
  const sessionCookie = "__Host-cleanpay-v1-session";
  function req(path: string, method: string, cookie = "", payload?: object) {
    return new Request("https://app.test" + path, { method, headers: {
      origin: "https://app.test", cookie, authorization: "Bearer ignored",
      ...(payload ? { "content-type": "application/json" } : {}),
    }, body: payload ? JSON.stringify(payload) : undefined });
  }
  async function login(person: typeof people[number]) {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const attempt = await requestCode(req("/auth/v1/email/request-code", "POST", "", { email: person.email }));
    const handle = attempt.cookies.get("__Host-cleanpay-v1-attempt")?.value;
    expect(handle).toMatch(/^[a-f0-9]{64}$/u);
    const headers = new Headers();
    headers.append("set-cookie", "cabinet_refresh_token=refresh-" + person.id + "; Secure; HttpOnly");
    headers.append("set-cookie", "cabinet_csrf_token=csrf-" + person.id + "; Secure");
    fetchMock.mockResolvedValueOnce(Response.json({ access_token: token(person.id), expires_in: 900 }, { headers }))
      .mockResolvedValueOnce(Response.json(person));
    const done = await verify(req("/auth/v1/email/verify", "POST", "__Host-cleanpay-v1-attempt=" + handle, { code: "123456" }));
    expect(done.status).toBe(204);
    return sessionCookie + "=" + done.cookies.get(sessionCookie)!.value;
  }
  const [a,b] = [await login(people[0]),await login(people[1])];
  expect(a).not.toBe(b);
  expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/api/v1/auth/email/code","/api/v1/auth/email/verify","/api/v1/users/me",
    "/api/v1/auth/email/code","/api/v1/auth/email/verify","/api/v1/users/me",
  ]);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if(path === "/api/v1/auth/logout") return new Response(null,{status:204});
    const bearer = new Headers(init.headers).get("authorization");
    const person = people.find(p => bearer === "Bearer " + token(p.id));
    if(!person) throw new Error("Missing expected stored token");
    if(path === "/api/v1/users/me") return Response.json(person);
    const id = person.id;
    if(path === "/api/v1/subscriptions/me") return Response.json({total:1,
      items:[{id,status:"ACTIVE",expire_at:"2027-01-05T00:00:00Z",is_trial:false,is_unlimited:false}]});
    if(path === "/api/v1/transactions/me") return Response.json({total:1,page:1,page_size:20,
      items:[{id,status:"PAID",final_price:"23.07",currency:"RUB",purchase_type:"NEW",created_at:null}]});
    if(path === "/api/v1/plans/catalog") return Response.json({total:1,anchor_currency:"RUB",
      items:[{id,name:"Fixture",type:"UNLIMITED",is_trial:false,durations:[{days:0,
        prices:[{currency:"RUB",price:"23.07",discounted_price:null}]}]}]});
    throw new Error("Unplanned upstream path");
  });
  const base = "/auth/v1/session";
  const routes = [[subscriptions, "/subscriptions"], [transactions, "/transactions"], [catalog, "/catalog"]] as const;
  const check = async (person: typeof people[number], cookie: string) => {
    const info = await profile(req(base,"POST",cookie));
    expect(info.status).toBe(200);
    expect(await info.json()).toEqual(person);
    for(const [handler,suffix] of routes){
      const response = await handler(req(base+suffix,"POST",cookie));
      expect(response.status).toBe(200);
      expect((await response.json()).items.map((item:{id:number})=>item.id)).toEqual([person.id]);
    }
  };
  await Promise.all([check(people[0],a),check(people[1],b)]);
  expect((await logout(req(base,"DELETE",a))).status).toBe(204);
  const calls = fetchMock.mock.calls.length;
  expect((await profile(req(base,"POST",a))).status).toBe(401);
  for(const [handler,suffix] of routes) expect((await handler(req(base+suffix,"POST",a))).status).toBe(401);
  expect(fetchMock.mock.calls).toHaveLength(calls);
  await check(people[1],b);
});
