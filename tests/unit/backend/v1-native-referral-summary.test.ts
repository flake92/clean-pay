import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as list } from "@/app/auth/v1/session/referrals/route";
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
  return list(new Request("https://app.test/auth/v1/session/referrals"+query, {
    method:"POST",headers:{origin:requestOrigin,authorization:"Bearer browser-supplied",
      cookie:handle?"__Host-cleanpay-v1-session="+handle:"access_token=legacy"},body,
  }));
}

beforeEach(()=>{
  vi.resetAllMocks(); state.clear();
  vi.stubGlobal("fetch",transport);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE","true");
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION","true");
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_SUMMARY","true");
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
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_SUMMARY",undefined);
  expect((await invoke()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_SUMMARY","true");
  expect((await invoke(undefined,"","https://outside.test")).status).toBe(403);
  expect((await invoke()).status).toBe(401);
  vi.stubEnv("NODE_ENV","production");
  expect((await invoke("a".repeat(64))).status).toBe(404);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath("/auth/v1/session/referrals")).toBe(true);
  expect(isPublicPath("/auth/v1/session/referrals/arbitrary")).toBe(false);
});





const raw={
  referral_code:"FIXTURE-LEGACY123",referrer_id:777,referrer:{email:"not-forwarded@example.test"},points:"123456789012",bonus_days:25,
  counts_by_level:{"1":2,"2":1},rewards:[{type:"POINTS",amount:"4",created_at:"2026-12-10T12:13:14Z",buyer:{email:"private@example.test"}}],
  program:{enabled:true,reward_type:"POINTS",reward_strategy:"AMOUNT",accrual_strategy:"FIRST_PAYMENT",max_level:2,reward_amounts:{"1":"4","2":"2"}},
};
it("projects only native actor totals and reward details; proves stored bearer and no transport of private linked identities",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  transport.mockResolvedValueOnce(Response.json(raw,{headers:{"set-cookie":"upstream-cookie=private"}}));
  const result=await invoke(saved.handle);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.getSetCookie()).toEqual([]);
  expect(await result.json()).toEqual({
    referralCode:"FIXTURE-LEGACY123",pointsBalance:"123456789012",bonusDays:25,countsByLevel:{"1":2,"2":1},
    rewards:[{type:"POINTS",amount:"4",createdAt:"2026-12-10T12:13:14Z"}],
    program:{enabled:true,rewardType:"POINTS",rewardStrategy:"AMOUNT",accrualStrategy:"FIRST_PAYMENT",rewardAmounts:{"1":"4","2":"2"},maxLevel:2},
  });
  const [url,init]=transport.mock.calls[0];
  expect(String(url)).toBe("https://upstream.test/api/v1/referrals/me");
  expect(init.method).toBe("GET");
  expect(init.headers).toEqual({authorization:"Bearer fixture.access.jwt"});
  expect(init.body).toBeUndefined();
});
it("refuses client account selectors and discards a late response after revocation",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  vi.mocked(redisCommand).mockClear();
  expect((await invoke(saved.handle,"?referrer_id=12")).status).toBe(400);
  expect((await invoke(saved.handle,"","https://app.test","{}")).status).toBe(400);
  expect(redisCommand).not.toHaveBeenCalled();
  transport.mockImplementationOnce(async()=>{
    await loadNativeSession(origin,saved.handle,true);
    return Response.json(raw);
  });
  const replay=await invoke(saved.handle);
  expect(replay.status).toBe(401);
  expect(await replay.text()).toBe("");
});
it("fails closed on malformed decimal, outside scope levels, and excessive upstream body",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  for(const payload of [{...raw,referral_code:"CODE/OTHER"},{...raw,referral_code:"CODE_OTHER"},{...raw,points:0},{...raw,points:"1e6"},{...raw,counts_by_level:{"4":1}},
    {...raw,rewards:[{type:"UNRECOGNIZED",amount:"4",created_at:"2026-12-10"}]},{...raw,noise:"x".repeat(132000)}]){
    transport.mockResolvedValueOnce(Response.json(payload));
    expect((await invoke(saved.handle)).status).toBe(502);
  }
  transport.mockResolvedValueOnce(Response.json({...raw,referral_code:null,counts_by_level:{},rewards:[]}));
  expect((await invoke(saved.handle)).status).toBe(200);
});

it("accepts only a truly empty request stream and rejects one byte before session lookup",async()=>{
  const saved=(await createNativeSession(origin,fixture,30))!;
  vi.mocked(redisCommand).mockClear();
  const response=await invoke(saved.handle,"","https://app.test"," ");
  expect(response.status).toBe(400);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();

  const emptyRequest=new Request("https://app.test/auth/v1/session/referrals",{
    method:"POST",headers:{origin:"https://app.test",cookie:"__Host-cleanpay-v1-session="+saved.handle},body:"",
  });
  expect(emptyRequest.body).not.toBeNull();
  transport.mockResolvedValueOnce(Response.json(raw));
  const result=await list(emptyRequest);
  expect(result.status).toBe(200);
  expect((await result.json()).pointsBalance).toBe(raw.points);
  expect(transport).toHaveBeenCalledTimes(1);
});
