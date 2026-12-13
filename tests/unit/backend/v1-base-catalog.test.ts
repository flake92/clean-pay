import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as list } from "@/app/auth/v1/session/catalog/route";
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
const money={currency:"RUB",price:"3499999999999.040000",discounted_price:"299.00"};
const a={id:81,name:"Synthetic plan",type:"UNLIMITED",is_trial:false,durations:[{days:0,prices:[money]}]};
const valid={items:[a],total:1,anchor_currency:"RUB"};
function invoke(handle?:string,query="",requestOrigin="https://app.test",body?:string){
  return list(new Request("https://app.test/auth/v1/session/catalog"+query, {
    method:"POST",headers:{origin:requestOrigin,authorization:"Bearer browser-supplied",
      cookie:handle?"__Host-cleanpay-v1-session="+handle:"access_token=legacy"},body,
  }));
}

beforeEach(()=>{
  vi.resetAllMocks(); state.clear();
  vi.stubGlobal("fetch",transport);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE","true");
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION","true");
  vi.stubEnv("CLEAN_PAY_V1_BASE_CATALOG","true");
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
  vi.stubEnv("CLEAN_PAY_V1_BASE_CATALOG",undefined);
  expect((await invoke()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_BASE_CATALOG","true");
  expect((await invoke(undefined,"","https://outside.test")).status).toBe(403);
  expect((await invoke()).status).toBe(401);
  vi.stubEnv("NODE_ENV","production");
  expect((await invoke("a".repeat(64))).status).toBe(404);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath("/auth/v1/session/catalog")).toBe(true);
  expect(isPublicPath("/auth/v1/session/catalog/arbitrary")).toBe(false);
});



it("reads only the base catalog using the saved bearer and projects exact currency price text",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  const payload={...valid,items:[{...a,plan_code:"private",description_markup:"<a>extra</a>",icon_emoji_id:"1",
    durations:[{...a.durations[0],prices:[{...money,final_amount:"private",gateway_type:"GATEWAY"}]}]}]};
  transport.mockResolvedValueOnce(Response.json(payload,{headers:{"set-cookie":"upstream-token=private"}}));
  const result=await invoke(saved.handle);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(result.headers.getSetCookie()).toEqual([]);
  expect(await result.json()).toEqual(valid);
  const [url,init]=transport.mock.calls[0];
  expect(String(url)).toBe("https://upstream.test/api/v1/plans/catalog");
  expect(init.method).toBe("GET");
  expect(init.headers).toEqual({authorization:"Bearer fixture.access.jwt"});
  expect(init.body).toBeUndefined();
});

it("accepts a zero-byte browser POST even with an empty body stream", async () => {
  const saved = (await createNativeSession(origin, fixture, 30))!;
  const request = new Request("https://app.test/auth/v1/session/catalog", {
    method: "POST",
    headers: { origin: "https://app.test", cookie: "__Host-cleanpay-v1-session=" + saved.handle },
    body: "",
  });
  expect(request.body).not.toBeNull();
  transport.mockResolvedValueOnce(Response.json(valid));
  expect((await list(request)).status).toBe(200);
  expect(transport).toHaveBeenCalledTimes(1);
});

it("refuses selectors or a body before loading a session",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  vi.mocked(redisCommand).mockClear();
  for(const query of ["?plan_code=fixture","?renew_subscription_id=31","?user_id=12","?page=2"]){
    expect((await invoke(saved.handle,query)).status).toBe(400);
  }
  for (const body of ["{}", " "]) expect((await invoke(saved.handle, "", "https://app.test", body)).status).toBe(400);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it("accepts empty results and unlimited periods but refuses a trial leaked into base results",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  const empty={...valid,items:[],total:0};
  transport.mockResolvedValueOnce(Response.json(empty));
  expect(await (await invoke(saved.handle)).json()).toEqual(empty);
  transport.mockResolvedValueOnce(Response.json({...valid,items:[{...a,is_trial:true}]}));
  expect((await invoke(saved.handle)).status).toBe(502);
});

it("refuses duplicate identities or currencies, count mismatch or numeric amounts",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  for(const payload of [{...valid,total:2},{...valid,total:2,items:[a,a]},
    {...valid,items:[{...a,durations:[{days:0,prices:[money,money]}]}]},
    {...valid,items:[{...a,durations:[{days:0,prices:[{...money,price:49.01}]}]}]}]){
    transport.mockResolvedValueOnce(Response.json(payload));
    expect((await invoke(saved.handle)).status).toBe(502);
  }
});

it("does not relay upstream errors or excessive body data",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockResolvedValueOnce(new Response("private",{status:403}));
  const bad=await invoke(saved.handle);
  expect(bad.status).toBe(401);
  expect(await bad.text()).toBe("");
  transport.mockResolvedValueOnce(Response.json({...valid,privateBody:"p".repeat(70000)}));
  const huge=await invoke(saved.handle);
  expect(huge.status).toBe(502);
  expect(await huge.text()).toBe("");
});

it("discards the catalog if the saved session is removed during upstream work",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockImplementationOnce(async()=>{
    await loadNativeSession(origin,saved.handle,true);
    return Response.json(valid);
  });
  const result=await invoke(saved.handle);
  expect(result.status).toBe(401);
  expect(await result.text()).toBe("");
});
