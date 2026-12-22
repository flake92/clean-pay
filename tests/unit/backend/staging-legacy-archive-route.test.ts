import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enabled: vi.fn(), source: vi.fn(), session: vi.fn(),
  rows: vi.fn(), current: vi.fn(), store: vi.fn(),
}));
vi.mock("@/app/_composition/remnashop-v1-runtime", async (original) => {
  const actual = await original<typeof import("@/app/_composition/remnashop-v1-runtime")>();
  return {
    ...actual,
    getEnv: () => ({ publicAppUrl: "https://cleanpay.test" }),
    nativeOrigin: () => new URL("https://stock.test"),
    nativeSessionEnabled: mocks.enabled,
    validateRequestSource: mocks.source,
    loadNativeSession: mocks.session,
  };
});
vi.mock("@/backend/integrations/remnashop/staging-legacy-archive-store", () => ({
  stagingLegacyArchiveStore: mocks.store,
}));
import { POST } from "@/app/auth/v1/session/legacy-transactions/route";

const stamp = { target: "cleanpay-archive-staging", generation: 1, archiveSha256: "a".repeat(64), importSha256: "b".repeat(64) };
const actor = { userId: 7, canonicalEmail: "fixture@example.test", accessToken: "fixture-native-token", expiresAt: 4_000_000_000_000 };
const ledger = {
  stamp, nativeAccountId: 7, legacyOwnerIds: [11], complete: true, rows: [
    { id: 8, ownerId: 11, status: "COMPLETED", kind: "GIFT", currency: "USD", amount: "12.3", createdAt: "2026-01-01T10:00:00Z" },
  ],
};
const handle = "__Host-cleanpay-v1-session=" + "a".repeat(64);

function read({ cookie = handle, search = "", body }: { cookie?: string; search?: string; body?: string } = {}) {
  return POST(new Request("https://cleanpay.test/auth/v1/session/legacy-transactions" + search, {
    method: "POST", headers: { cookie, origin: "https://cleanpay.test" }, body,
  }));
}

describe("staging archive HTTP boundary", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("CLEAN_PAY_V1_ARCHIVE_STAGING", "true");
    mocks.enabled.mockReturnValue(true);
    mocks.source.mockReturnValue({ ok: true });
    mocks.session.mockResolvedValue(actor);
    mocks.store.mockReturnValue({ readBoundRows: mocks.rows, isCurrent: mocks.current });
    mocks.rows.mockResolvedValue(ledger);
    mocks.current.mockResolvedValue(true);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("is disabled by default and does not open the store", async () => {
    vi.stubEnv("CLEAN_PAY_V1_ARCHIVE_STAGING", "");
    expect((await read()).status).toBe(404);
    expect(mocks.store).not.toHaveBeenCalled();
  });

  it("rejects foreign source, query identity, missing session handle and body before archive work", async () => {
    mocks.source.mockReturnValueOnce({ ok: false });
    expect((await read()).status).toBe(403);
    expect((await read({ search: "?user=8" })).status).toBe(400);
    expect((await read({ cookie: "" })).status).toBe(401);
    expect((await read({ body: "{}" })).status).toBe(400);
    expect(mocks.rows).not.toHaveBeenCalled();
  });

  it("derives owner from server session, rechecks generation and omits identity from response", async () => {
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ status: "read-only", complete: true, items: [
      { source: "legacy", status: "COMPLETED", kind: "GIFT", currency: "USD", amount: "12.30", createdAt: "2026-01-01T10:00:00.000000Z" },
    ] });
    expect(mocks.rows).toHaveBeenCalledExactlyOnceWith(7, 20);
    expect(mocks.current).toHaveBeenCalledExactlyOnceWith(7, stamp);
  });

  it("denies authenticated foreign owner and suppresses rows when stamp or session changes", async () => {
    mocks.session.mockResolvedValueOnce({ ...actor, userId: 8 });
    expect((await read()).status).toBe(503);
    expect(mocks.current).not.toHaveBeenCalled();
    mocks.current.mockResolvedValueOnce(false);
    expect((await read()).status).toBe(503);
    mocks.session.mockResolvedValueOnce(actor).mockResolvedValueOnce(actor)
      .mockResolvedValueOnce({ ...actor, accessToken: "rotated-fixture-token" });
    expect((await read()).status).toBe(401);
  });
});
