import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as list } from "@/app/auth/v1/session/transactions/route";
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
const a={id:81,status:"REFUNDED",final_price:"3499999999999.040000",currency:"RUB",
  purchase_type:"CHANGE",created_at:null};
const page={items:[a],total:2,page:2,page_size:1};
function invoke(handle?:string,query="",requestOrigin="https://app.test",body?:string){
  return list(new Request("https://app.test/auth/v1/session/transactions"+query, {
    method:"POST",headers:{origin:requestOrigin,authorization:"Bearer browser-supplied",
      cookie:handle?"__Host-cleanpay-v1-session="+handle:"access_token=legacy"},body,
  }));
}

beforeEach(()=>{
  vi.resetAllMocks(); state.clear();
  vi.stubGlobal("fetch",transport);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE","true");
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION","true");
  vi.stubEnv("CLEAN_PAY_V1_PAYMENT_HISTORY","true");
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
  vi.stubEnv("CLEAN_PAY_V1_PAYMENT_HISTORY",undefined);
  expect((await invoke()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_PAYMENT_HISTORY","true");
  expect((await invoke(undefined,"","https://outside.test")).status).toBe(403);
  expect((await invoke()).status).toBe(401);
  vi.stubEnv("NODE_ENV","production");
  expect((await invoke("a".repeat(64))).status).toBe(404);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath("/auth/v1/session/transactions")).toBe(true);
  expect(isPublicPath("/auth/v1/session/transactions/arbitrary")).toBe(false);
});


it("uses the stored bearer, limits the query and returns exact decimal text without extra fields",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockResolvedValueOnce(Response.json({...page,items:[{...a,gateway_type:"YOO_KASSA",
    target_subscription_id:99,provider_id:"private",base_price:"3800000000000.00"}]},
    {headers:{"set-cookie":"upstream-token=private"}}));
  const result=await invoke(saved.handle,"?page=2&page_size=1");
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(result.headers.getSetCookie()).toEqual([]);
  expect(await result.json()).toEqual(page);
  const [url,init]=transport.mock.calls[0];
  expect(String(url)).toBe("https://upstream.test/api/v1/transactions/me?page=2&page_size=1");
  expect(init.method).toBe("GET");
  expect(init.headers).toEqual({authorization:"Bearer fixture.access.jwt"});
  expect(init.body).toBeUndefined();
});

it("rejects foreign account selectors, duplicate or unbounded paging, and browser bodies",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  vi.mocked(redisCommand).mockClear();
  for(const query of ["?user_id=99","?page=1&page=2","?page=0","?page=1001","?page_size=51","?page_size=01","?page=1e2"]){
    expect((await invoke(saved.handle,query)).status).toBe(400);
  }
  expect((await invoke(saved.handle,"","https://app.test","{}")).status).toBe(400);
  expect((await invoke(saved.handle,"","https://app.test"," ")).status).toBe(400);
  expect(transport).not.toHaveBeenCalled();
  expect(redisCommand).not.toHaveBeenCalled();
});

it("accepts a zero-byte stream without accepting a body or widening scope",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  const request=new Request("https://app.test/auth/v1/session/transactions?page=1&page_size=20",{
    method:"POST",headers:{origin:"https://app.test",cookie:"__Host-cleanpay-v1-session="+saved.handle},body:"",
  });
  expect(request.body).not.toBeNull();
  const response={items:[],total:0,page:1,page_size:20};
  transport.mockResolvedValueOnce(Response.json(response));
  expect(await (await list(request)).json()).toEqual(response);
  expect(transport).toHaveBeenCalledTimes(1);
});

it("uses bounded defaults and accepts an empty page",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  const empty={items:[],total:0,page:1,page_size:20};
  transport.mockResolvedValueOnce(Response.json(empty));
  expect(await (await invoke(saved.handle)).json()).toEqual(empty);
  expect(String(transport.mock.calls[0][0])).toContain("?page=1&page_size=20");
});

it("fails closed on incorrect metadata, duplicates, unknown statuses and numeric amounts",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  for(const payload of [{...page,page:1},{...page,page_size:2},{...page,total:1},
    {...page,items:[{...a,status:"UNKNOWN"}]},{...page,items:[{...a,final_price:1.04}]}]){
    transport.mockResolvedValueOnce(Response.json(payload));
    expect((await invoke(saved.handle,"?page=2&page_size=1")).status).toBe(502);
  }
  transport.mockResolvedValueOnce(Response.json({items:[a,a],total:2,page:1,page_size:20}));
  expect((await invoke(saved.handle)).status).toBe(502);
});

it("rejects oversized content and upstream denial without returning their bodies",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockResolvedValueOnce(Response.json({...page,secret:"p".repeat(70000)}));
  const tooBig=await invoke(saved.handle,"?page=2&page_size=1");
  expect(tooBig.status).toBe(502);
  expect(await tooBig.text()).toBe("");
  transport.mockResolvedValueOnce(new Response("private",{status:403}));
  const denied=await invoke(saved.handle);
  expect(denied.status).toBe(401);
  expect(await denied.text()).toBe("");
});

it("does not return history after the session is removed during upstream work",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockImplementationOnce(async()=>{
    await loadNativeSession(origin,saved.handle,true);
    return Response.json(page);
  });
  const result=await invoke(saved.handle,"?page=2&page_size=1");
  expect(result.status).toBe(401);
  expect(await result.text()).toBe("");
});
