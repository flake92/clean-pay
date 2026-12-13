import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as unsubscribe } from "@/app/api/unsubscribe/route";
import { browserMutationPolicy } from "@/shared/edge/proxy-mutation-policy";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";

const transport=vi.fn();
const synthetic="123."+"a".repeat(43);
const standard="List-Unsubscribe=One-Click";
function request(query="token="+synthetic,body=standard,headers?:Record<string,string>) {
  return unsubscribe(new Request("https://app.test/api/unsubscribe?"+query,{
    method:"POST",body,headers:{"content-type":"application/x-www-form-urlencoded",
      "cookie":"legacy=fixture-cookie","authorization":"Bearer fixture-browser",...headers},
  }));
}

beforeEach(()=>{
  vi.resetAllMocks(); vi.stubGlobal("fetch",transport);
  vi.stubEnv("CLEAN_PAY_V1_MARKETING_UNSUBSCRIBE","true");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN","https://upstream.test");
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

it("keeps the distinct native path disabled by default and in production",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_MARKETING_UNSUBSCRIBE",undefined);
  expect((await request()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_MARKETING_UNSUBSCRIBE","true");
  vi.stubEnv("NODE_ENV","production");
  expect((await request()).status).toBe(404);
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath("/api/unsubscribe")).toBe(true);
  expect(isPublicPath("/api/unsubscribe/extras")).toBe(false);
  expect(isPublicPath("/api/notifications/unsubscribe")).toBe(true);
});

it("separates shape and form validation from native signature verification",async()=>{
  for(const query of ["","token=7.N."+"a".repeat(32),"token="+synthetic+"&token="+synthetic,
     "token="+synthetic+"&origin=legacy","token=0."+"a".repeat(43)]){
    expect((await request(query)).status).toBe(400);
  }
  expect((await request(undefined,"unexpected-body")).status).toBe(400);
  expect((await request(undefined,"List-Unsubscribe=One-Click&x=1")).status).toBe(400);
  expect((await request(undefined,standard,{"content-type":"application/json"})).status).toBe(415);
  expect((await request(undefined,standard,{"next-action":"synthetic"})).status).toBe(400);
  expect(transport).not.toHaveBeenCalled();
});

it("forwards only the synthetic capability to the pinned native domain, with no legacy fallback",async()=>{
  transport.mockResolvedValueOnce(new Response(null,{status:204,headers:{"set-cookie":"upstream-fixture=not-forwarded"}}));
  const result=await request();
  expect(result.status).toBe(204);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  expect(result.headers.getSetCookie()).toEqual([]);
  expect(transport).toHaveBeenCalledTimes(1);
  const [url,init]=transport.mock.calls[0];
  expect(String(url)).toBe("https://upstream.test/api/v1/unsubscribe?token="+synthetic);
  expect(init).toMatchObject({method:"POST",redirect:"error",cache:"no-store"});
  expect(init.headers).toBeUndefined();
  expect(init.body).toBeUndefined();
  for(const [code,expected] of [[400,400],[422,400],[429,429],[500,503]]){
    transport.mockResolvedValueOnce(new Response("not-forwarded",{status:code}));
    const failure=await request();
    expect(failure.status).toBe(expected);
    expect(await failure.text()).toBe("");
  }
});

it("allows only the flagged one-click mailbox POST to skip origin checks, not a server action or subpath",async()=>{
  const base={method:"POST",pathname:"/api/unsubscribe",headers:new Headers({"content-type":"application/x-www-form-urlencoded"}),
    trustedAppUrl:"https://app.test",hasAccessCookie:false,hasRefreshCookie:false,cloneBody:()=>null};
  await expect(browserMutationPolicy(base)).resolves.toMatchObject({ok:false,status:403});
  await expect(browserMutationPolicy({...base,nativeMarketingUnsubscribe:true})).resolves.toEqual({ok:true});
  await expect(browserMutationPolicy({...base,nativeMarketingUnsubscribe:true,pathname:"/api/unsubscribe/extra"})).resolves.toMatchObject({ok:false,status:403});
  await expect(browserMutationPolicy({...base,nativeMarketingUnsubscribe:true,headers:new Headers({"next-action":"fixture"})})).resolves.toMatchObject({ok:false,status:403});
  await expect(browserMutationPolicy({...base,pathname:"/api/notifications/unsubscribe"})).resolves.toEqual({ok:true});
});
