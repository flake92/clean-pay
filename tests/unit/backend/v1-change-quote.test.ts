import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as estimate } from "@/app/auth/v1/session/subscriptions/change-quote/route";
import { redisCommand } from "@/backend/cache/redis";
import { assertRateLimit } from "@/backend/limits/rate-limit";
import { createNativeSession, loadNativeSession } from "@/backend/integrations/remnashop/native-cabinet-session";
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
const selection={plan_id:81,duration_days:30,currency:"RUB",change_subscription_id:15};
const plan={id:81,name:"Synthetic",type:"UNLIMITED",is_trial:false,
  durations:[{days:30,prices:[{currency:"RUB",price:"399.00",discounted_price:"299.00"}]}]};
const catalog={items:[plan],total:1,anchor_currency:"RUB"};
const quote={base_price:"399.00",final_price:"299.00",plan_discount_percent:25,discount_percent:0,currency:"RUB",change_credit:"80.200",change_credit_days:11};
const path="/auth/v1/session/subscriptions/change-quote";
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
  for(const name of ["REQUEST_CODE","NATIVE_SESSION","CHANGE_QUOTE"])vi.stubEnv("CLEAN_PAY_V1_"+name,"true");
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

const subscriptions={items:[{id:15},{id:18}],total:2};

it("requires its own flag and does not allow an implicit target or other operation",async()=>{
  const {handle}=await save();
  vi.stubEnv("CLEAN_PAY_V1_CHANGE_QUOTE",undefined);
  vi.stubEnv("CLEAN_PAY_V1_BASE_QUOTE","true");
  expect((await invoke(handle)).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_CHANGE_QUOTE","true");
  expect((await invoke(handle,{plan_id:81,duration_days:30,currency:"RUB"})).status).toBe(400);
  expect((await invoke(handle,{...selection,renew_subscription_id:15})).status).toBe(400);
  expect((await invoke(handle,selection,{origin:"https://other.test"})).status).toBe(403);
  vi.stubEnv("NODE_ENV","production");
  expect((await invoke(handle)).status).toBe(404);
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath(path)).toBe(true);
  expect(isPublicPath(path+"/order")).toBe(false);
});

it("checks ownership, then native base catalogue choices for a change, and estimates only the explicit selection",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(subscriptions)).mockResolvedValueOnce(Response.json(catalog))
    .mockResolvedValueOnce(Response.json({...quote, private_value:"must not escape"}));
  const result=await invoke(handle);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual(quote);
  expect(transport.mock.calls.map(([url,init])=>[String(url),init.method,init.headers.authorization])).toEqual([
    ["https://upstream.test/api/v1/subscriptions/me","GET","Bearer fixture.access.jwt"],
    ["https://upstream.test/api/v1/plans/catalog","GET","Bearer fixture.access.jwt"],
    ["https://upstream.test/api/v1/checkout/quote","POST","Bearer fixture.access.jwt"],
  ]);
  expect(JSON.parse(transport.mock.calls[2][1].body)).toEqual(selection);
  expect(assertRateLimit).toHaveBeenCalledWith({action:"v1_change_quote",sessionId:"17",limit:20,windowSeconds:60});
});

it("does not forward a foreign ID, even when the requested plan is visible",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(subscriptions));
  expect((await invoke(handle,{...selection,change_subscription_id:999})).status).toBe(404);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(String(transport.mock.calls[0][0])).toBe("https://upstream.test/api/v1/subscriptions/me");
});

it("refuses a partial or duplicate owned-subscription list",async()=>{
  const {handle}=await save();
  for(const payload of [{...subscriptions,total:3},{...subscriptions,items:[{id:15},{id:15}]}]){
    transport.mockResolvedValueOnce(Response.json(payload));
    expect((await invoke(handle)).status).toBe(502);
  }
  expect(transport).toHaveBeenCalledTimes(2);
});

it("does not estimate a choice absent from the native change catalogue",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(subscriptions)).mockResolvedValueOnce(Response.json(catalog));
  expect((await invoke(handle,{...selection,duration_days:60})).status).toBe(404);
  expect(transport).toHaveBeenCalledTimes(2);
});

it("stops if the native session is removed while ownership is checked",async()=>{
  const {handle}=await save();
  transport.mockImplementationOnce(async()=>{
    await loadNativeSession(origin,handle,true);
    return Response.json(subscriptions);
  });
  expect((await invoke(handle)).status).toBe(401);
  expect(transport).toHaveBeenCalledTimes(1);
});

it("rejects malformed or currency-mismatched stock change credit without leaking a private body",async()=>{
  const {handle}=await save();
  for(const payload of [{...quote,change_credit:80.2},{...quote,currency:"USD"},{...quote,change_credit_days:-1}]){
    transport.mockResolvedValueOnce(Response.json(subscriptions)).mockResolvedValueOnce(Response.json(catalog))
      .mockResolvedValueOnce(Response.json(payload));
    const result=await invoke(handle);
    expect(result.status).toBe(502);
    expect(await result.text()).toBe("");
  }
});

it("keeps stock same-plan rejection non-disclosing and never creates an order",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(subscriptions)).mockResolvedValueOnce(Response.json(catalog))
    .mockResolvedValueOnce(Response.json({code:"CHANGE_SAME_PLAN",detail:"private"},{status:400}));
  const result=await invoke(handle);
  expect(result.status).toBe(404);
  expect(await result.text()).toBe("");
  expect(transport.mock.calls.filter(([,init])=>init.method==="POST").map(([url])=>String(url)))
    .toEqual(["https://upstream.test/api/v1/checkout/quote"]);
});
