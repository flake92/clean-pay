import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeHistoryHttpRehearsal } from "../../../scripts/remnashop-v1/native-history-http-rehearsal";
const url="https://cleanpay.test/auth/v1/session/transactions";
const request=(suffix="",init:RequestInit={method:"POST"})=>new Request(url+suffix,init);
const instant="2026-12-12T15:00:00.1Z";
const stock={items:[{id:1,status:"PAID",purchase_type:"RENEW",currency:"USD",final_price:"4.50",created_at:instant,provider:"secret"}],page:1,page_size:20,total:1};
const evidence={generation:7,archiveSha256:"a".repeat(64),importSha256:"b".repeat(64)};
const old={evidence,owners:[{nativeId:3,legacyId:9}],rows:[{id:1,ownerId:9,status:"REFUNDED",kind:"NEW",currency:"USD",total:"4",createdAt:instant,paymentRef:"secret"}],complete:true};
function deps(){
 return {authorize:vi.fn<()=>Promise<{userId:number;accessToken:string}|null>>().mockResolvedValue({userId:3,accessToken:"fixture"}),
  isCurrent:vi.fn<()=>Promise<boolean>>().mockResolvedValue(true),validateSource:vi.fn(()=>true),
  nativeHistory:vi.fn<()=>Promise<Response>>().mockImplementation(async()=>Response.json(stock)),
  readArchive:vi.fn<()=>Promise<unknown>>().mockResolvedValue(old),
  authorizeRelease:vi.fn<()=>Promise<"current" | "session-closed" | "archive-stale">>().mockResolvedValue("current")};
}
afterEach(()=>vi.unstubAllEnvs());
describe("test-only authenticated history",()=>{
 it("blocks production and caller-owned queries/body before dependencies",async()=>{
  const d=deps();
  expect((await nativeHistoryHttpRehearsal(request("?ownerId=3"),d)).status).toBe(400);
  expect((await nativeHistoryHttpRehearsal(request("",{method:"POST",body:"x"}),d)).status).toBe(400);
  vi.stubEnv("NODE_ENV","production");
  expect((await nativeHistoryHttpRehearsal(request(),d)).status).toBe(404);
  expect(d.authorize).not.toHaveBeenCalled();
 });
 it("passes the exact authenticated request internally and emits only proven display fields",async()=>{
  const d=deps(); const original=request();
  const response=await nativeHistoryHttpRehearsal(original,d);
  expect(response.status).toBe(200);
  expect(d.nativeHistory).toHaveBeenCalledWith(original);
  expect(d.authorizeRelease).toHaveBeenCalledWith(expect.any(Request),{userId:3,accessToken:"fixture"},evidence);
  const x=await response.json();
  expect(x.items.map((row:{key:string;status:string})=>[row.key,row.status])).toEqual([["legacy:1","REFUNDED"],["native:1","PAID"]]);
  expect(x.complete).toBe(true);
  expect(JSON.stringify(x)).not.toMatch(/provider|secret|ownerId|paymentRef|token/u);
 });
 it("does not consult the archive after unauthenticated or expired native session",async()=>{
  const d=deps();
  d.authorize.mockResolvedValueOnce(null);
  expect((await nativeHistoryHttpRehearsal(request(),d)).status).toBe(401);
  d.nativeHistory.mockResolvedValueOnce(new Response(null,{status:401}));
  expect((await nativeHistoryHttpRehearsal(request(),d)).status).toBe(401);
  d.isCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await nativeHistoryHttpRehearsal(request(),d)).status).toBe(401);
  expect(d.readArchive).not.toHaveBeenCalled();
 });
 it("fails closed for mismatched ownership and discards data if the session changed",async()=>{
  const d=deps();
  d.readArchive.mockResolvedValueOnce({...old,owners:[{nativeId:4,legacyId:9}]});
  expect((await nativeHistoryHttpRehearsal(request(),d)).status).toBe(503);
  d.isCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await nativeHistoryHttpRehearsal(request(),d)).status).toBe(401);
 });
 it("marks the archive incomplete honestly and denies inconsistent upstream pagination",async()=>{
  const d=deps();
  d.readArchive.mockResolvedValueOnce({...old,complete:false});
  expect((await (await nativeHistoryHttpRehearsal(request(),d)).json()).complete).toBe(false);
  d.nativeHistory.mockResolvedValueOnce(Response.json({...stock,total:2}));
  expect((await nativeHistoryHttpRehearsal(request(),d)).status).toBe(503);
 });
 it("discards already read rows when archive approval is revoked while the read is open",async()=>{
  const d=deps();
  let deliver!: (snapshot: unknown)=>void;
  let entered!: ()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  let allowed=true;
  d.readArchive.mockImplementationOnce(()=>new Promise(resolve=>{deliver=resolve;entered();}));
  d.authorizeRelease.mockImplementation(async()=>allowed ? "current" : "archive-stale");
  const pending=nativeHistoryHttpRehearsal(request(),d);
  await started;
  allowed=false;
  deliver(old);
  const response=await pending;
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({outcome:"unavailable"});
  expect(d.authorizeRelease).toHaveBeenCalledWith(expect.any(Request),{userId:3,accessToken:"fixture"},evidence);
 });
 it("does not serialize evidence metadata or release rows after a concurrent native logout",async()=>{
  const d=deps();
  expect(await (await nativeHistoryHttpRehearsal(request(),d)).text()).not.toMatch(/archiveSha256|importSha256|generation/u);
  d.authorizeRelease.mockResolvedValueOnce("session-closed");
  const response=await nativeHistoryHttpRehearsal(request(),d);
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({outcome:"not_authenticated"});
 });
});
