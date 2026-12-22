import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m=vi.hoisted(()=>({rate:vi.fn(),source:vi.fn(),fetch:vi.fn(),session:vi.fn(),preview:vi.fn(),claim:vi.fn(),outcome:vi.fn()}));
vi.mock("@/app/_composition/remnashop-v1-runtime",async()=>{
  const {nativeTelegramActor,readTelegramSessionHandle}=await import("@/backend/integrations/remnashop/native-telegram-session");
  const {readBoundedResponseText,cancelUpstreamResponseBody}=await import("@/backend/integrations/http/upstream-http");
  const {ServiceError}=await import("@/backend/errors/service-error");
  return {assertRateLimit:m.rate,validateRequestSource:m.source,credentialedFetch:m.fetch,
    loadTelegramSession:m.session,loadNativeMergePreview:m.preview,claimNativeMergeConfirmation:m.claim,
    recordNativeMergeDispatchOutcome:m.outcome,nativeTelegramActor,readTelegramSessionHandle,readBoundedResponseText,
    cancelUpstreamResponseBody,ServiceError,getEnv:()=>({publicAppUrl:"https://cp.test"}),nativeOrigin:()=>new URL("https://stock.test")};
});
import { POST } from "@/app/auth/v1/telegram/merge-confirm/route";

const mailbox="fixture@scope.invalid", actor={id:5,telegram_id:7};
const cookie="__Host-cleanpay-v1-telegram="+"a".repeat(64);
const request=(handle="b".repeat(64),extra:object={},c=cookie)=>new Request("https://cp.test/auth/v1/telegram/merge-confirm",{
  method:"POST",headers:{cookie:c,"content-type":"application/json"},body:JSON.stringify({handle,...extra}),
});
const mutationCalls=()=>m.fetch.mock.calls.filter(([url])=>url.pathname.endsWith("/merge"));

describe("fixture-only CleanPay native merge confirmation",()=>{
  beforeEach(()=>{
    vi.resetAllMocks();
    vi.stubEnv("NODE_ENV","test");
    for(const [suffix,value] of Object.entries({
      WEBAPP:"true",MERGE_FIXTURE:"true",MERGE_CONFIRM_FIXTURE:"true",MERGE_FIXTURE_MAILBOX:mailbox,
      MERGE_FIXTURE_ACTOR:"5",MERGE_FIXTURE_TELEGRAM:"7",MERGE_FIXTURE_ORIGIN:"https://stock.test",
      MERGE_FIXTURE_JOURNAL_KEY:"c".repeat(64),
    }))vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_"+suffix,value);
    m.source.mockReturnValue({ok:true});
    m.session.mockResolvedValue({actor,accessToken:"fixture-proof"});
    m.preview.mockResolvedValue({mailbox,mergeToken:"native-fixture-ticket",expiresAt:Date.now()+12000});
    m.claim.mockResolvedValue(true);m.outcome.mockResolvedValue(true);
    m.fetch.mockImplementation(async(url:URL)=>Response.json({...actor,email:url.pathname.endsWith("/merge")?mailbox:null,ignored:"private"}));
  });
  afterEach(()=>{vi.unstubAllEnvs();});

  it("disables confirmation in production and under a missing independent flag",async()=>{
    vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_MERGE_CONFIRM_FIXTURE","false");
    expect((await POST(request())).status).toBe(404);
    vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_MERGE_CONFIRM_FIXTURE","true");vi.stubEnv("NODE_ENV","production");
    expect((await POST(request())).status).toBe(404);
    expect(m.fetch).not.toHaveBeenCalled();expect(m.claim).not.toHaveBeenCalled();
  });
  it("denies wrong origin, unexpected actor field, missing session and expired or wrong preview",async()=>{
    m.source.mockReturnValueOnce({ok:false});
    expect((await POST(request())).status).toBe(403);
    expect((await POST(request(undefined,{actor:5}))).status).toBe(400);
    expect((await POST(request(undefined,{},""))).status).toBe(401);
    m.preview.mockResolvedValueOnce({mailbox:"wrong@scope.invalid",expiresAt:Date.now()+1234});
    expect((await POST(request())).status).toBe(409);
    m.preview.mockResolvedValueOnce({mailbox,expiresAt:Date.now()-1});
    expect((await POST(request())).status).toBe(409);
    expect(mutationCalls()).toHaveLength(0);expect(m.claim).not.toHaveBeenCalled();
  });
  it("uses a stable pair fence on distinct handles and returns only acknowledgement",async()=>{
    m.claim.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const results=await Promise.all([POST(request()),POST(request("d".repeat(64)))]);
    expect(results.map(x=>x.status).sort()).toEqual([200,409]);
    const success=results.find(x=>x.status===200)!;
    expect(await success.json()).toEqual({status:"acknowledged"});
    expect(success.headers.get("cache-control")).toBe("private, no-store");
    expect(mutationCalls()).toHaveLength(1);
    expect(JSON.parse(mutationCalls()[0][1].body)).toEqual({merge_token:"native-fixture-ticket"});
    expect(m.claim.mock.calls[0][0].pairHash).toBe(m.claim.mock.calls[1][0].pairHash);
    expect(m.claim.mock.calls[0][0].attemptHash).not.toBe(m.claim.mock.calls[1][0].attemptHash);
  });
  it("does not dispatch when PostgreSQL cannot confirm the claim or the local session disappears",async()=>{
    m.claim.mockRejectedValueOnce(new Error("not confirmed"));
    expect((await POST(request())).status).toBe(503);
    m.session.mockResolvedValueOnce({actor,accessToken:"fixture-proof"})
      .mockResolvedValueOnce({actor,accessToken:"fixture-proof"}).mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(202);
    expect(mutationCalls()).toHaveLength(0);
    expect(m.outcome).toHaveBeenCalledWith(m.claim.mock.calls[1][0],"UNCERTAIN");
  });
  it("holds the fence on invalid stock survivor or failed outcome write",async()=>{
    for(const outcomeFails of [false,true]){
      m.fetch.mockResolvedValueOnce(Response.json({...actor,email:null}))
        .mockResolvedValueOnce(Response.json({...actor,id:outcomeFails?actor.id:9,email:mailbox}));
      if(outcomeFails)m.outcome.mockRejectedValueOnce(new Error("journal disconnected"));
      const res=await POST(request());
      expect(res.status).toBe(202);expect(await res.json()).toEqual({status:"uncertain"});
    }
    expect(mutationCalls()).toHaveLength(2);
    expect(m.outcome.mock.calls.filter(([,state])=>state==="UNCERTAIN")).toHaveLength(2);
  });
});
