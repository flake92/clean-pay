import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/auth/v1/session/transactions/status/route";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";

const d = vi.hoisted(() => ({ gate:vi.fn(), source:vi.fn(), handle:vi.fn(), session:vi.fn(), fetch:vi.fn() }));
vi.mock("@/app/_composition/remnashop-v1-runtime",()=>({
  getEnv:()=>({publicAppUrl:"https://app.test"}),
  nativeCabinetReadSessionEnabled:d.gate,
  nativeFeatureEnabled:(env:Record<string,string|undefined>,name:string)=>env["CLEAN_PAY_V1_"+name]==="true",
  readNativeSessionHandle:d.handle,
  loadNativeSession:d.session,
  nativeOrigin:()=>new URL("https://stock.test"),
  credentialedFetch:d.fetch,
  validateRequestSource:d.source,
  cancelUpstreamResponseBody:async (r:Response)=>r.body?.cancel(),
  readBoundedResponseText:async (r:Response,o:{maxBytes:number})=>{
    const value=await r.text();
    if(new TextEncoder().encode(value).length>o.maxBytes)throw new Error("overflow");
    return value;
  },
}));

const route="/auth/v1/session/transactions/status";
const owner={userId:8,canonicalEmail:"owner@example.test",accessToken:"fixture-token"};
const visible={id:17,status:"PENDING",final_price:"1.25",currency:"USD",purchase_type:"NEW",created_at:null};
const req=(data:unknown={transaction_id:17},suffix="",contentType="application/json")=>new Request("https://app.test"+route+suffix,{
  method:"POST",headers:{origin:"https://app.test","content-type":contentType},body:JSON.stringify(data),
});
beforeEach(()=>{
  vi.resetAllMocks();vi.stubEnv("CLEAN_PAY_V1_PAYMENT_HISTORY","true");
  d.gate.mockReturnValue(true);d.source.mockReturnValue({ok:true});
  d.handle.mockReturnValue("fixture-session");d.session.mockResolvedValue(owner);
  d.fetch.mockResolvedValue(Response.json({...visible, secret:"do-not-project", payment_url:"secret"}, {headers:{"set-cookie":"upstream=not-for-client"}}));
});
afterEach(()=>vi.unstubAllEnvs());

it("publishes only the exact guarded path and makes no upstream call when disabled",async()=>{
  expect(isPublicPath(route)).toBe(true);
  expect(isPublicPath(route+"/guess")).toBe(false);
  d.gate.mockReturnValueOnce(false);
  expect((await POST(req())).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_PAYMENT_HISTORY","false");
  expect((await POST(req())).status).toBe(404);
  expect(d.fetch).not.toHaveBeenCalled();
});
it("validates the origin, authenticated handle and single safe transaction ID",async()=>{
  d.source.mockReturnValueOnce({ok:false});
  expect((await POST(req())).status).toBe(403);
  d.handle.mockReturnValueOnce(null);
  expect((await POST(req())).status).toBe(401);
  for(const body of [{transaction_id:0},{transaction_id:1.5},{transaction_id:"17"},{transaction_id:17,user_id:9},{transaction_id:Number.MAX_SAFE_INTEGER+1}])
    expect((await POST(req(body))).status).toBe(400);
  expect((await POST(req({transaction_id:17},"?x=1"))).status).toBe(400);
  expect((await POST(req({transaction_id:17},"","text/plain"))).status).toBe(415);
  expect(d.fetch).not.toHaveBeenCalled();
});
it("reads only through the own-order GET endpoint and strips upstream custom fields/cookies",async()=>{
  const r=await POST(req());
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(r.headers.get("set-cookie")).toBeNull();
  expect(await r.json()).toEqual(visible);
  expect(d.fetch).toHaveBeenCalledExactlyOnceWith(new URL("https://stock.test/api/v1/transactions/me/17"),
    expect.objectContaining({method:"GET",cache:"no-store",headers:{authorization:"Bearer fixture-token"}}));
});
it("does not distinguish another owner's order from a missing order",async()=>{
  for (const status of [403,404]) {
    d.fetch.mockResolvedValueOnce(new Response("not exposed",{status}));
    const r=await POST(req());expect(r.status).toBe(404);expect(await r.text()).toBe("");
  }
});
it("does not leak a response from a changed or ended session",async()=>{
  d.session.mockResolvedValueOnce(owner).mockResolvedValueOnce(null);
  const r=await POST(req());expect(r.status).toBe(401);expect(await r.text()).toBe("");
});
it("fails closed on a different ID, unknown payment status and malformed prices",async()=>{
  for(const data of [{...visible,id:18},{...visible,status:"DEBIT_UNKNOWN"},{...visible,final_price:"-1.00"}]){
    d.fetch.mockResolvedValueOnce(Response.json(data));
    expect((await POST(req())).status).toBe(502);
  }
});
it("preserves upstream rate-limit behavior without forwarding bodies or retrying",async()=>{
  d.fetch.mockResolvedValueOnce(new Response("not exposed",{status:429}));
  const r=await POST(req());expect(r.status).toBe(429);expect(await r.text()).toBe("");
  expect(d.fetch).toHaveBeenCalledTimes(1);
});
