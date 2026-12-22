import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as estimate } from "@/app/auth/v1/session/quote/route";
import { redisCommand } from "@/backend/cache/redis";
import { assertRateLimit } from "@/backend/limits/rate-limit";
import { createNativeSession, loadNativeSession } from "@/backend/integrations/remnashop/native-cabinet-session";
import { ServiceError } from "@/backend/errors/service-error";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";

vi.mock("@/backend/cache/redis",()=>({redisCommand:vi.fn()}));
vi.mock("@/backend/limits/rate-limit",()=>({assertRateLimit:vi.fn()}));
vi.mock("@/backend/config/env",()=>({getEnv:()=>({
  publicAppUrl:"https://app.test",
  webRefreshKeyring:{primary:{id:"fixture",secret:"synthetic-encryption-key"},previous:[]},
})}));

const transport=vi.fn(), state=new Map<string,string>();
const origin=new URL("https://upstream.test");
const fixture={accessToken:"fixture.access.jwt",refresh:"fixture-refresh",csrf:"fixture-csrf",
  userId:17,canonicalEmail:"fixture@example.test"};
const selection={plan_id:81,duration_days:30,currency:"RUB"};
const plan={id:81,name:"Synthetic",type:"UNLIMITED",is_trial:false,
  durations:[{days:30,prices:[{currency:"RUB",price:"399.00",discounted_price:"299.00"}]}]};
const catalog={items:[plan],total:1,anchor_currency:"RUB"};
const quote={base_price:"399.00",final_price:"299.00",plan_discount_percent:25,discount_percent:0,currency:"RUB"};
const path="/auth/v1/session/quote";
function invoke(handle?:string, body:object|string=selection, opts?:{search?:string;origin?:string;media?:string}){
  return estimate(new Request("https://app.test"+path+(opts?.search??""),{
    method:"POST",headers:{origin:opts?.origin??"https://app.test",authorization:"Bearer browser-supplied",
      "content-type":opts?.media??"application/json",
      cookie:handle?"__Host-cleanpay-v1-session="+handle:"access_token=legacy"},
    body:typeof body==="string"?body:JSON.stringify(body),
  }));
}
const save=async()=>(await createNativeSession(origin,fixture,30))!;

beforeEach(()=>{
  vi.resetAllMocks(); state.clear();
  vi.stubGlobal("fetch",transport);
  for(const name of ["REQUEST_CODE","NATIVE_SESSION","BASE_QUOTE"])vi.stubEnv("CLEAN_PAY_V1_"+name,"true");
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

it("requires the explicit non-production flag, trusted source and native session",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_BASE_QUOTE",undefined);
  expect((await invoke()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_BASE_QUOTE","true");
  expect((await invoke(undefined,selection,{origin:"https://other.test"})).status).toBe(403);
  expect((await invoke()).status).toBe(401);
  vi.stubEnv("NODE_ENV","production");
  expect((await invoke("a".repeat(64))).status).toBe(404);
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath(path)).toBe(true);
  expect(isPublicPath(path+"/order")).toBe(false);
});

it("allows only the pinned isolated production origins through to the session guard",async()=>{
  vi.stubEnv("NODE_ENV","production");
  vi.stubEnv("CLEAN_PAY_V1_ISOLATED_RELEASE_CABINET","true");
  vi.stubEnv("APP_URL","https://pay.ci.clean-pay.dev");
  vi.stubEnv("NEXT_PUBLIC_APP_URL","https://pay.ci.clean-pay.dev");
  expect((await invoke()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN","https://remnashop-cabinet.test:8443");
  expect((await invoke()).status).toBe(401);
  vi.stubEnv("APP_URL","https://app.test");
  expect((await invoke()).status).toBe(404);
  expect(transport).not.toHaveBeenCalled();
});

it("uses the stored bearer and surfaces only the currency and exact amounts",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(catalog)).mockResolvedValueOnce(Response.json({
    ...quote, final_price:"3499999999999.040000", discount_source:"private", purchase_url:"private", token:"private",
  },{headers:{"set-cookie":"upstream-token=private"}}));
  const result=await invoke(handle);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(result.headers.getSetCookie()).toEqual([]);
  expect(await result.json()).toEqual({...quote,final_price:"3499999999999.040000"});
  expect(transport.mock.calls.map(([url,init])=>[String(url),init.method,init.headers.authorization])).toEqual([
    ["https://upstream.test/api/v1/plans/catalog","GET","Bearer fixture.access.jwt"],
    ["https://upstream.test/api/v1/checkout/quote","POST","Bearer fixture.access.jwt"],
  ]);
  expect(JSON.parse(transport.mock.calls[1][1].body)).toEqual(selection);
  expect(assertRateLimit).toHaveBeenCalledWith({action:"v1_base_quote",sessionId:"17",limit:20,windowSeconds:60});
});

it("rejects untrusted selectors, wrong content type, query and oversized body before upstream",async()=>{
  const {handle}=await save();
  for(const key of ["payment_method","gateway_type","plan_code","renew_subscription_id","change_subscription_id","user_id","email","expected_price"]){
    expect((await invoke(handle,{...selection,[key]:"x"})).status).toBe(400);
  }
  expect((await invoke(handle,{...selection,duration_days:-1})).status).toBe(400);
  expect((await invoke(handle,selection,{search:"?plan_code=test"})).status).toBe(400);
  expect((await invoke(handle,selection,{media:"text/plain"})).status).toBe(415);
  expect((await invoke(handle," ".repeat(1100))).status).toBe(400);
  expect(transport).not.toHaveBeenCalled();
});

it("does not price IDs, durations or currencies outside the current visible catalog",async()=>{
  const {handle}=await save();
  for(const payload of [{...selection,plan_id:18},{...selection,duration_days:60},{...selection,currency:"USD"}]){
    transport.mockResolvedValueOnce(Response.json(catalog));
    expect((await invoke(handle,payload)).status).toBe(404);
  }
  expect(transport).toHaveBeenCalledTimes(3);
  expect(transport.mock.calls.every(([,init])=>init.method==="GET")).toBe(true);
});

it("withholds invalid responses and upstream error bodies",async()=>{
  const {handle}=await save();
  for(const bad of [{...quote,currency:"USD"},{...quote,final_price:299.00},{...quote,debug:"x".repeat(10000)}]){
    transport.mockResolvedValueOnce(Response.json(catalog)).mockResolvedValueOnce(Response.json(bad));
    const r=await invoke(handle);
    expect(r.status).toBe(502);
    expect(await r.text()).toBe("");
  }
  transport.mockResolvedValueOnce(Response.json(catalog)).mockResolvedValueOnce(new Response("private",{status:404}));
  expect((await invoke(handle)).status).toBe(404);
});

it("does not request a quote after session removal seen during catalog retrieval",async()=>{
  const {handle}=await save();
  transport.mockImplementationOnce(async()=>{
    await loadNativeSession(origin,handle,true);
    return Response.json(catalog);
  });
  expect((await invoke(handle)).status).toBe(401);
  expect(transport).toHaveBeenCalledTimes(1);
});

it("withholds a quote if the native session is removed while it is being calculated",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(catalog)).mockImplementationOnce(async()=>{
    await loadNativeSession(origin,handle,true);
    return Response.json(quote);
  });
  const result=await invoke(handle);
  expect(result.status).toBe(401);
  expect(await result.text()).toBe("");
});

it("does not call upstream when the estimate rate limit is exceeded",async()=>{
  const {handle}=await save();
  vi.mocked(assertRateLimit).mockRejectedValueOnce(new ServiceError("RATE_LIMITED",429));
  expect((await invoke(handle)).status).toBe(429);
  expect(transport).not.toHaveBeenCalled();
});
