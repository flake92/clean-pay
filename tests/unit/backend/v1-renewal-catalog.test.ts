import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { POST as catalog } from "@/app/auth/v1/session/subscriptions/renewal-catalog/route";
import { NativeConnectPreview } from "@/app/cabinet/native-connect-preview";
import { nativeRenewalPricePreviewEnabled } from "@/app/cabinet/native-base-price-view";
import { redisCommand } from "@/backend/cache/redis";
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
const endpoint="/auth/v1/session/subscriptions/renewal-catalog";
const save=async()=>(await createNativeSession(origin,fixture,30))!;
const request=(handle?:string, body: unknown={subscription_id:15}, appOrigin="https://app.test", query="") => catalog(
  new Request("https://app.test"+endpoint+query,{
    method:"POST",headers:{origin:appOrigin,"content-type":"application/json",
    cookie:handle?"__Host-cleanpay-v1-session="+handle:"access_token=legacy"},body:JSON.stringify(body),
  }),
);
const owned={items:[{id:15}],total:1};
const base={items:[{id:81,name:"Synthetic",type:"UNLIMITED",is_trial:false,
 durations:[{days:30,prices:[{currency:"RUB",price:"399.00",discounted_price:"299.00"}]}]}],total:1,anchor_currency:"RUB"};
const renewalFlags={CLEAN_PAY_V1_RENEWAL_PRICE_PREVIEW:"true",CLEAN_PAY_V1_RENEWAL_CATALOG:"true",CLEAN_PAY_V1_RENEWAL_QUOTE:"true"};

beforeEach(()=>{
  vi.resetAllMocks(); state.clear();
  vi.stubGlobal("fetch",transport);
  for(const name of ["REQUEST_CODE","NATIVE_SESSION","RENEWAL_CATALOG","RENEWAL_QUOTE"])vi.stubEnv("CLEAN_PAY_V1_"+name,"true");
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

it("requires opt-in and separate flags; production cannot open either preview or route",async()=>{
  expect(nativeRenewalPricePreviewEnabled({ ...renewalFlags, NODE_ENV:"development" })).toBe(true);
  expect(nativeRenewalPricePreviewEnabled({ ...renewalFlags, NODE_ENV:"production" })).toBe(false);
  for(const key of Object.keys(renewalFlags)) expect(nativeRenewalPricePreviewEnabled({...renewalFlags,[key]:""})).toBe(false);
  expect(renderToStaticMarkup(createElement(NativeConnectPreview))).not.toContain("Рассчитать продление");
  vi.stubEnv("CLEAN_PAY_V1_RENEWAL_CATALOG", undefined);
  expect((await request()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_RENEWAL_CATALOG", "true");
  vi.stubEnv("NODE_ENV", "production");
  expect((await request()).status).toBe(404);
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath(endpoint)).toBe(true);
  expect(isPublicPath(endpoint+"/other")).toBe(false);
});

it("guards source, opaque session, JSON selector and scope before upstream",async()=>{
  const {handle}=await save();
  expect((await request(undefined)).status).toBe(401);
  expect((await request(handle,{subscription_id:15},"https://other.test")).status).toBe(403);
  expect((await request(handle,{subscription_id:15},"https://app.test","?anything=1")).status).toBe(400);
  for(const body of [{},{subscription_id:"15"},{subscription_id:0},{subscription_id:2147483648},{subscription_id:15,user_id:99}]){
    expect((await request(handle,body)).status).toBe(400);
  }
  expect(transport).not.toHaveBeenCalled();
});

it("loads catalog only for verified owner and rechecks ownership before returning projected data",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(owned))
    .mockResolvedValueOnce(Response.json({...base,checkout_url:"never returned"}))
    .mockResolvedValueOnce(Response.json(owned));
  const result=await request(handle);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual({...base,subscription_id:15});
  expect(transport.mock.calls.map(([url,init])=>[String(url),init.method,init.headers])).toEqual([
   ["https://upstream.test/api/v1/subscriptions/me","GET",{authorization:"Bearer fixture.access.jwt"}],
   ["https://upstream.test/api/v1/plans/catalog?renew_subscription_id=15","GET",{authorization:"Bearer fixture.access.jwt"}],
   ["https://upstream.test/api/v1/subscriptions/me","GET",{authorization:"Bearer fixture.access.jwt"}],
  ]);
});

it("does not ask for a different customer's catalog",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json({items:[{id:18}],total:1}));
  expect((await request(handle)).status).toBe(404);
  expect(transport).toHaveBeenCalledTimes(1);
});

it("does not expose options after ownership changes",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(owned)).mockResolvedValueOnce(Response.json(base))
    .mockResolvedValueOnce(Response.json({items:[],total:0}));
  const result=await request(handle);
  expect(result.status).toBe(404);
  expect(await result.text()).toBe("");
});

it("does not expose options after logout while catalog is pending",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(owned)).mockImplementationOnce(async()=>{
    await loadNativeSession(origin,handle,true);
    return Response.json(base);
  });
  const result=await request(handle);
  expect(result.status).toBe(401);
  expect(await result.text()).toBe("");
  expect(transport).toHaveBeenCalledTimes(2);
});

it("does not expose malformed choices or reflect the native body",async()=>{
  const {handle}=await save();
  transport.mockResolvedValueOnce(Response.json(owned)).mockResolvedValueOnce(Response.json({...base,total:2}));
  const result=await request(handle);
  expect(result.status).toBe(502);
  expect(await result.text()).toBe("");
});
