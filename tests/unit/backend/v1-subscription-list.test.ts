import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as list } from "@/app/auth/v1/session/subscriptions/route";
import { redisCommand } from "@/backend/cache/redis";
import { createNativeSession, loadNativeSession } from "@/backend/integrations/remnashop/native-cabinet-session";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";

vi.mock("@/backend/cache/redis",()=>({redisCommand:vi.fn()}));
vi.mock("@/backend/config/env",()=>({
  getEnv:()=>({publicAppUrl:"https://app.test",
    webRefreshKeyring:{primary:{id:"fixture",secret:"synthetic-encryption-key"},previous:[]}}),
}));

const transport=vi.fn(), state=new Map<string,string>();
const origin=new URL("https://upstream.test");
const fixture={accessToken:"fixture.access.jwt",refresh:"fixture-refresh",csrf:"fixture-csrf",
  userId:17,canonicalEmail:"fixture@example.test"};
const a={id:81,status:"ACTIVE",expire_at:"2027-01-05T13:14:15.123456Z",is_trial:false,is_unlimited:false};
const b={...a,id:82,status:"EXPIRED",is_trial:true};
function invoke(handle?:string,requestOrigin="https://app.test"){
  return list(new Request("https://app.test/auth/v1/session/subscriptions?subscription_id=99", {
    method:"POST",headers:{origin:requestOrigin,authorization:"Bearer browser-supplied",
      cookie:handle?"__Host-cleanpay-v1-session="+handle:"access_token=legacy"},
  }));
}

beforeEach(()=>{
  vi.resetAllMocks(); state.clear();
  vi.stubGlobal("fetch",transport);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE","true");
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION","true");
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_LIST","true");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN",origin.origin);
  vi.mocked(redisCommand).mockImplementation(async parts=>{
    const [op,key,value]=parts; const k=String(key);
    if(op==="SET"){state.set(k,String(value));return "OK";}
    const entry=state.get(k)??null;
    if(op==="GETDEL")state.delete(k);
    return entry;
  });
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

it("requires the separate production-disabled flag, trusted origin and an opaque native handle",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_LIST",undefined);
  expect((await invoke()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_LIST","true");
  expect((await invoke(undefined,"https://outside.test")).status).toBe(403);
  expect((await invoke()).status).toBe(401);
  vi.stubEnv("NODE_ENV","production");
  expect((await invoke("a".repeat(64))).status).toBe(404);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath("/auth/v1/session/subscriptions")).toBe(true);
  expect(isPublicPath("/auth/v1/session/subscriptions/arbitrary")).toBe(false);
});

it("reads only the native own-list using the stored bearer and strips links, signatures and account fields",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  const upstream=Response.json({items:[{...a,url:"https://private.test/link",connect_signature:"private-fixture",user_id:17},b],
    total:2,account:"fixture@example.test"},{headers:{"set-cookie":"upstream-token=private"}});
  transport.mockResolvedValueOnce(upstream);
  const response=await invoke(saved.handle);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(await response.json()).toEqual({items:[a,b],total:2});
  const [url,init]=transport.mock.calls[0];
  expect(String(url)).toBe("https://upstream.test/api/v1/subscriptions/me");
  expect(init.method).toBe("GET");
  expect(init.headers).toEqual({authorization:"Bearer fixture.access.jwt"});
  expect(init.body).toBeUndefined();
});

it("accepts an empty own list but refuses count mismatches, duplicate IDs and invalid expiry",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  for(const payload of [{items:[a],total:3},{items:[a,a],total:2},{items:[{...a,expire_at:"yesterday"}],total:1}]){
    transport.mockResolvedValueOnce(Response.json(payload));
    expect((await invoke(saved.handle)).status).toBe(502);
  }
  transport.mockResolvedValueOnce(Response.json({items:[],total:0}));
  expect(await (await invoke(saved.handle)).json()).toEqual({items:[],total:0});
});

it("refuses an upstream oversized body without forwarding content",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockResolvedValueOnce(Response.json({items:[],total:0,privateBody:"p".repeat(70000)}));
  const result=await invoke(saved.handle);
  expect(result.status).toBe(502);
  expect(await result.text()).toBe("");
});

it("discards the list when the local session is removed during upstream work",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockImplementationOnce(async()=>{
    await loadNativeSession(origin,saved.handle,true);
    return Response.json({items:[a],total:1});
  });
  const result=await invoke(saved.handle);
  expect(result.status).toBe(401);
  expect(await result.text()).toBe("");
});

const graceItem = { ...a, grace_until:"2027-01-06T13:14:15Z", effective_traffic_limit:25, effective_device_limit:2 };
const noGraceItem = { ...b, grace_until:null, effective_traffic_limit:0, effective_device_limit:0 };

it("keeps the existing native list unchanged until the separate owned entitlement projection is enabled",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockResolvedValueOnce(Response.json({items:[graceItem,noGraceItem],total:2}));
  expect(await (await invoke(saved.handle)).json()).toEqual({items:[a,b],total:2});
});

it("projects only pinned grace and effective limits for the owned native list; no secrets or write",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_GRACE_LIMITS","true");
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockResolvedValueOnce(Response.json({items:[{...graceItem,addon_entitlements:[{id:17}],
    url:"https://private.test/link",connect_signature:"private-fixture",external_squad:"fixture-id"},noGraceItem],total:2}));
  const r=await invoke(saved.handle);
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(await r.json()).toEqual({items:[graceItem,noGraceItem],total:2});
  const [url,init]=transport.mock.calls[0];
  expect(String(url)).toBe("https://upstream.test/api/v1/subscriptions/me");
  expect(init.method).toBe("GET");
  expect(init.body).toBeUndefined();
});

it("rejects malformed or incomplete pinned entitlement data and still checks native session after read",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_GRACE_LIMITS","true");
  const saved=(await createNativeSession(origin,fixture,30))!;
  for(const payload of [{items:[graceItem],total:2},{items:[graceItem,graceItem],total:2},
    {items:[a],total:1},{items:[{...graceItem,grace_until:"yesterday"}],total:1},
    {items:[{...graceItem,effective_device_limit:-1}],total:1},{items:[{...graceItem,effective_traffic_limit:2147483648}],total:1}]){
    transport.mockResolvedValueOnce(Response.json(payload));
    expect((await invoke(saved.handle)).status).toBe(502);
  }
  transport.mockImplementationOnce(async()=>{
    await loadNativeSession(origin,saved.handle,true);
    return Response.json({items:[graceItem],total:1});
  });
  expect((await invoke(saved.handle)).status).toBe(401);
});