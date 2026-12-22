import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PATCH, POST } from "@/app/auth/v1/session/profile-name/route";
import { nativeNamePreviewEnabled, nativeOwnName } from "@/shared/edge/native-name-preview";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";
import { redisCommand } from "@/backend/cache/redis";
import { createNativeSession, loadNativeSession } from "@/backend/integrations/remnashop/native-cabinet-session";

vi.mock("@/backend/cache/redis",()=>({redisCommand:vi.fn()}));
vi.mock("@/backend/limits/rate-limit",()=>({assertRateLimit:vi.fn()}));
vi.mock("@/backend/config/env",()=>({getEnv:()=>({
  publicAppUrl:"https://app.test",
  webRefreshKeyring:{primary:{id:"fixture",secret:"synthetic-encryption-key"},previous:[]},
})}));
const fetchStock=vi.fn();
const memory=new Map<string,string>();
const origin=new URL("https://upstream.test");
const fixture={accessToken:"fixture.access.jwt",refresh:"fixture-refresh",csrf:"fixture-csrf",userId:17,canonicalEmail:"fixture@example.test"};
const endpoint="/auth/v1/session/profile-name";
const owner=(name="Mock Old",id=17)=>({name,id,email:fixture.canonicalEmail,role:"not projected",privileged_settings:"not projected"});
const save=async()=>(await createNativeSession(origin,fixture,30))!.handle;
function req(handle?:string, body?:unknown, reqOrigin="https://app.test", suffix="") {
  return new Request("https://app.test"+endpoint+suffix,{method:body===undefined?"POST":"PATCH",headers:{
    origin:reqOrigin, "content-type":"application/json",
    cookie:handle?"__Host-cleanpay-v1-session="+handle:"access_token=legacy",
  },...(body===undefined?{}:{body:JSON.stringify(body)})});
}
beforeEach(()=>{
  vi.resetAllMocks();memory.clear();
  vi.stubGlobal("fetch",fetchStock);
  for(const key of ["REQUEST_CODE","NATIVE_SESSION","CABINET_NAME_PREVIEW"]) vi.stubEnv("CLEAN_PAY_V1_"+key,"true");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN",origin.origin);
  vi.mocked(redisCommand).mockImplementation(async parts=>{
    const [op,key,value]=parts; const k=String(key);
    if(op==="SET"){memory.set(k,String(value));return "OK";}
    const entry=memory.get(k)??null;
    if(op==="GETDEL")memory.delete(k);
    return entry;
  });
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

it("keeps the path exact and both methods off in production",async()=>{
  expect(isPublicPath(endpoint)).toBe(true);
  expect(isPublicPath(endpoint+"/other")).toBe(false);
  expect(nativeNamePreviewEnabled({})).toBe(false);
  expect(nativeOwnName.safeParse("Новый пользователь").success).toBe(true);
  vi.stubEnv("NODE_ENV","production");
  expect((await POST(req())).status).toBe(404);
  expect((await PATCH(req(undefined,{name:"New"}))).status).toBe(404);
  expect(fetchStock).not.toHaveBeenCalled();
});
it("requires same-origin opaque session and rejects extra fields",async()=>{
  const h=await save();
  expect((await POST(req())).status).toBe(401);
  expect((await PATCH(req(h,{name:"New"},"https://other.test"))).status).toBe(403);
  expect((await PATCH(req(h,{name:"New"},"https://app.test","?x=1"))).status).toBe(400);
  for(const body of [{name:""},{name:"A\nB"},{name:"a".repeat(65)},{name:"New",id:2},{name:"New",email:"other@example.test"},{name:"New",new_password:"not forwarded"}]){
    expect((await PATCH(req(h,body))).status).toBe(400);
  }
  expect(fetchStock).not.toHaveBeenCalled();
});
it("reads only the display name for actor, with no-store",async()=>{
  const h=await save();
  fetchStock.mockResolvedValueOnce(Response.json(owner()));
  const r=await POST(req(h));
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(await r.json()).toEqual({name:"Mock Old"});
  expect(fetchStock).toHaveBeenCalledTimes(1);
});
it("sends one name-only change and confirms actual saved data by readback",async()=>{
  const h=await save();
  fetchStock.mockResolvedValueOnce(Response.json(owner())).mockResolvedValueOnce(Response.json(owner("Новое имя")))
    .mockResolvedValueOnce(Response.json(owner("Новое имя")));
  const r=await PATCH(req(h,{name:" Новое имя "}));
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({name:"Новое имя"});
  expect(fetchStock.mock.calls.map(([url,init])=>[String(url),init.method,init.body??null])).toEqual([
    ["https://upstream.test/api/v1/users/me","GET",null],
    ["https://upstream.test/api/v1/users/me","PATCH",JSON.stringify({name:"Новое имя"})],
    ["https://upstream.test/api/v1/users/me","GET",null],
  ]);
});
it("does not mutate when owner differs, the session ended, or value already matches",async()=>{
  const h=await save();
  fetchStock.mockResolvedValueOnce(Response.json(owner("Foreign",18)));
  expect((await PATCH(req(h,{name:"New"}))).status).toBe(401);
  fetchStock.mockResolvedValueOnce(Response.json(owner()));
  expect((await PATCH(req(h,{name:"Mock Old"}))).status).toBe(200);
  fetchStock.mockImplementationOnce(async()=>{
    await loadNativeSession(origin,h,true);return Response.json(owner());
  });
  expect((await PATCH(req(h,{name:"New"}))).status).toBe(401);
  expect(fetchStock.mock.calls.map(([,init])=>init.method)).toEqual(["GET","GET","GET"]);
});
it("does not claim success or retry on ambiguous or divergent readback",async()=>{
  const h=await save();
  fetchStock.mockResolvedValueOnce(Response.json(owner())).mockResolvedValueOnce(Response.json(owner("New")))
    .mockResolvedValueOnce(Response.json(owner("Different")));
  const r=await PATCH(req(h,{name:"New"}));
  expect(r.status).toBe(502);
  expect(await r.text()).toBe("");
  expect(fetchStock.mock.calls.filter(([,init])=>init.method==="PATCH")).toHaveLength(1);
});
