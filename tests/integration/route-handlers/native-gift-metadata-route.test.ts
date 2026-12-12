import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/auth/v1/session/gifts/metadata/route";
import { credentialedFetch, loadNativeSession, nativeSessionEnabled, readNativeGiftMetadata, readNativeSessionHandle, validateRequestSource } from "@/app/_composition/remnashop-v1-runtime";

vi.mock("@/app/_composition/remnashop-v1-runtime", () => ({
  cancelUpstreamResponseBody: vi.fn(),
  credentialedFetch: vi.fn(),
  getEnv: () => ({ publicAppUrl: "https://cleanpay.fixture.invalid" }),
  loadNativeSession: vi.fn(),
  nativeOrigin: () => new URL("https://remnashop.fixture.invalid"),
  nativeSessionEnabled: vi.fn(),
  readNativeSessionHandle: vi.fn(),
  readNativeGiftMetadata: vi.fn(),
  readBoundedResponseText: (r: Response) => r.text(),
  validateRequestSource: vi.fn(),
}));

const endpoint = "https://cleanpay.fixture.invalid/auth/v1/session/gifts/metadata";
const session = {
  userId: 3, canonicalEmail: "fixture@example.org", accessToken: "fake-synthetic", refresh: "synthetic",
  csrf: "synthetic", expiresAt: 9999999999999,
};
const own = {
  ownerId: 3, publicRef: "fixture_opaque_display_001", status: "HISTORICAL_HOLD",
  durationDays: 30, planName: "Fixture", expiresAt: null,
};
const request = (query = "", body?: string) => new Request(endpoint + query, { method: "POST", body });
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv("CLEAN_PAY_V1_GIFT_METADATA","true");
  vi.mocked(nativeSessionEnabled).mockReturnValue(true);
  vi.mocked(validateRequestSource).mockReturnValue({ ok: true });
  vi.mocked(readNativeSessionHandle).mockReturnValue("synthetic-session-handle");
  vi.mocked(loadNativeSession).mockResolvedValue(session);
  vi.mocked(credentialedFetch).mockResolvedValue(Response.json({ id: 3, email: session.canonicalEmail }));
  vi.mocked(readNativeGiftMetadata).mockResolvedValue([own]);
});
afterEach(() => vi.unstubAllEnvs());

describe("native gift metadata staging route", () => {
  it("off-by-default with no native or database activity", async () => {
    vi.stubEnv("CLEAN_PAY_V1_GIFT_METADATA","");
    expect((await POST(request())).status).toBe(404);
    vi.stubEnv("CLEAN_PAY_V1_GIFT_METADATA","true");
    vi.mocked(nativeSessionEnabled).mockReturnValue(false);
    expect((await POST(request())).status).toBe(404);
    expect(credentialedFetch).not.toHaveBeenCalled();
    expect(readNativeGiftMetadata).not.toHaveBeenCalled();
  });
  it("never accepts a caller-selected owner in query or body", async () => {
    expect((await POST(request("?ownerId=4"))).status).toBe(400);
    expect((await POST(request("",'{"ownerId":4}'))).status).toBe(400);
    expect(readNativeGiftMetadata).not.toHaveBeenCalled();
  });
  it("projects safe fields only and binds both origin and authenticated ID to repository", async () => {
    const reply=await POST(request());
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("private, no-store");
    expect(readNativeGiftMetadata).toHaveBeenCalledWith({origin:"https://remnashop.fixture.invalid",ownerId:3});
    expect(await reply.json()).toEqual({items:[{
      publicRef:own.publicRef,status:own.status,durationDays:30,planName:"Fixture",expiresAt:null,
    }]});
  });
  it("keeps an unlimited duration as explicit zero without opening issuance", async () => {
    vi.mocked(readNativeGiftMetadata).mockResolvedValue([{...own, durationDays:0}]);
    const response=await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({items:[{durationDays:0,status:own.status,expiresAt:null}]});
    vi.mocked(credentialedFetch).mockResolvedValue(Response.json({id:3,email:session.canonicalEmail}));
    vi.mocked(readNativeGiftMetadata).mockResolvedValue([{...own, durationDays:-1}]);
    expect((await POST(request())).status).toBe(503);
  });
  it("denies a mismatched native email even when native numeric actor ID matches", async () => {
    vi.mocked(credentialedFetch).mockResolvedValue(Response.json({id:3,email:"other@example.org"}));
    expect((await POST(request())).status).toBe(401);
    expect(readNativeGiftMetadata).not.toHaveBeenCalled();
  });
  it("denies a trusted identity whose session changed before storage work", async () => {
    vi.mocked(loadNativeSession).mockResolvedValueOnce(session)
      .mockResolvedValueOnce({ ...session, accessToken: "renewed-test-token" });
    expect((await POST(request())).status).toBe(401);
    expect(readNativeGiftMetadata).not.toHaveBeenCalled();
  });
  it("rejects a malformed stock identity without consulting storage", async () => {
    vi.mocked(credentialedFetch).mockResolvedValue(Response.json({ id: "3", email: session.canonicalEmail }));
    expect((await POST(request())).status).toBe(502);
    expect(readNativeGiftMetadata).not.toHaveBeenCalled();
  });
  it("denies a session revoked while reading", async () => {
    vi.mocked(loadNativeSession).mockResolvedValueOnce(session).mockResolvedValueOnce(session).mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
  });
  it("rejects foreign, duplicate, or extra fields instead of returning partial or code", async () => {
    for(const rows of [[own,{...own,ownerId:4}],[own,own],[{...own,code:"never-output"}]]){
      vi.mocked(credentialedFetch).mockResolvedValue(Response.json({id:3,email:session.canonicalEmail}));
      vi.mocked(readNativeGiftMetadata).mockResolvedValue(rows);
      const response=await POST(request());
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("");
    }
  });
});
