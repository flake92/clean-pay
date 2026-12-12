import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as list } from "@/app/auth/v1/session/identities/route";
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
function invoke(handle?:string,query="",requestOrigin="https://app.test",body?:string){
  return list(new Request("https://app.test/auth/v1/session/identities"+query, {
    method:"POST",headers:{origin:requestOrigin,authorization:"Bearer browser-supplied",
      cookie:handle?"__Host-cleanpay-v1-session="+handle:"access_token=legacy"},body,
  }));
}

beforeEach(()=>{
  vi.resetAllMocks(); state.clear();
  vi.stubGlobal("fetch",transport);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE","true");
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION","true");
  vi.stubEnv("CLEAN_PAY_V1_IDENTITY_SUMMARY","true");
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

const owner = {id:17,email:"fixture@example.test",telegram_id:1};
const raw = {
  total:2, unrelated:"private",
  items:[
    {kind:"EMAIL",linked:true,editable:true,label:"private@example.test",secret:"not exposed"},
    {kind:"TELEGRAM",linked:false,editable:true,label:null},
  ],
};

it("flags off and production fail before reads; exact trusted origin and no selectors",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_IDENTITY_SUMMARY",undefined);
  expect((await invoke()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_IDENTITY_SUMMARY","true");
  expect((await invoke(undefined,"","https://outside.test")).status).toBe(403);
  expect((await invoke(undefined,"?user_id=12")).status).toBe(400);
  expect((await invoke(undefined,"","https://app.test","{}")).status).toBe(400);
  expect((await invoke()).status).toBe(401);
  vi.stubEnv("NODE_ENV","production");
  expect((await invoke("a".repeat(64))).status).toBe(404);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath("/auth/v1/session/identities")).toBe(true);
  expect(isPublicPath("/auth/v1/session/identities/email")).toBe(false);
});

it("reads only the current native account, projects booleans and never forwards labels or credentials",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockResolvedValueOnce(Response.json(owner)).mockResolvedValueOnce(
    Response.json(raw,{headers:{"set-cookie":"upstream-cookie=private"}}),
  );
  const result=await invoke(saved.handle);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.getSetCookie()).toEqual([]);
  expect(await result.json()).toEqual({items:[
    {kind:"EMAIL",linked:true,editable:true},
    {kind:"TELEGRAM",linked:false,editable:true},
  ]});
  expect(transport.mock.calls.map(([url])=>String(url))).toEqual([
    "https://upstream.test/api/v1/users/me",
    "https://upstream.test/api/v1/users/me/identities",
  ]);
  for(const [,init] of transport.mock.calls){
    expect(init).toMatchObject({method:"GET",cache:"no-store",headers:{authorization:"Bearer fixture.access.jwt"}});
    expect(init.body).toBeUndefined();
  }
});

it("returns no identity list when the native profile no longer matches the session",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  for(const candidate of [{...owner,id:18},{...owner,email:"different@example.test"},{...owner,email:null}]){
    transport.mockResolvedValueOnce(Response.json(candidate));
    expect((await invoke(saved.handle)).status).toBe(401);
  }
  expect(transport).toHaveBeenCalledTimes(3);
  expect(transport.mock.calls.every(([url])=>String(url).endsWith("/users/me"))).toBe(true);
});

it("discards the linked-method result after revocation while reading it",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockResolvedValueOnce(Response.json(owner)).mockImplementationOnce(async()=>{
    await loadNativeSession(origin,saved.handle,true);
    return Response.json(raw);
  });
  const result=await invoke(saved.handle);
  expect(result.status).toBe(401);
  expect(await result.text()).toBe("");
});

it("fails closed on malformed/oversize contracts without exposing upstream details",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  for(const candidate of [
    {...raw,total:3},
    {total:2,items:[raw.items[0],raw.items[0]]},
    {total:1,items:[{...raw.items[0],kind:"PASSKEY"}]},
    {total:1,items:[{...raw.items[0],editable:1}]},
    {...raw,noise:"x".repeat(16400)},
  ]){
    transport.mockResolvedValueOnce(Response.json(owner)).mockResolvedValueOnce(Response.json(candidate));
    const result=await invoke(saved.handle);
    expect(result.status).toBe(502);
    expect(await result.text()).toBe("");
  }
  transport.mockResolvedValueOnce(Response.json(owner)).mockResolvedValueOnce(new Response("private",{status:403}));
  const denied=await invoke(saved.handle);
  expect(denied.status).toBe(401);
  expect(await denied.text()).toBe("");
});
