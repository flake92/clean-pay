import { describe, expect, it, vi } from "vitest";

import { loadLegacyPaymentHistory } from "@/application/payments/load-legacy-payment-history";

import { archiveSnapshot } from "@/backend/integrations/remnashop/legacy-archive-codec";

const actor = { nativeAccountId: 7, sessionFence: "fixture-fence" };
const stamp = { target: "fixture-archive", generation: 1, archiveSha256: "a".repeat(64), importSha256: "b".repeat(64) };
const row = { id: 8, ownerId: 11, status: "COMPLETED", kind: "GIFT", currency: "USD", amount: "12.3", createdAt: "2026-01-01T10:00:00Z" };
const ledger = { stamp, nativeAccountId: 7, legacyOwnerIds: [11], complete: false, rows: [row] };
const gateway = () => ({
  authenticate: vi.fn().mockResolvedValue(actor),
  readBoundRows: vi.fn().mockResolvedValue(ledger),
  authorizeRelease: vi.fn().mockResolvedValue("current"),
});

function check(g: ReturnType<typeof gateway>) {
  return loadLegacyPaymentHistory({
    ...g,
    readBoundRows: async (accountId, limit) => {
      const parsed = archiveSnapshot.safeParse(await g.readBoundRows(accountId, limit));
      return parsed.success ? parsed.data : null;
    },
  });
}

describe("legacy payment history read contract", () => {
  it("only requests the verified native account, rechecks the stamp, and emits no identity, IDs or actions", async () => {
    const g = gateway();
    await expect(check(g)).resolves.toEqual({
      status: "read-only",
      complete: false,
      items: [{ source: "legacy", status: "COMPLETED", kind: "GIFT", currency: "USD", amount: "12.30", createdAt: "2026-01-01T10:00:00.000000Z" }],
    });
    expect(g.readBoundRows).toHaveBeenCalledExactlyOnceWith(7, 20);
    expect(g.authorizeRelease).toHaveBeenCalledExactlyOnceWith(actor, stamp);
  });

  it("sorts recent rows deterministically and preserves legacy states", async () => {
    const g = gateway();
    g.readBoundRows.mockResolvedValue({ ...ledger, complete: true, rows: [
      row, { ...row, id: 13, status: "REFUNDED", createdAt: "2026-01-02T10:00:00Z" },
      { ...row, id: 5, status: "PENDING" },
    ] });
    const result = await check(g);
    expect(result).toMatchObject({ status: "read-only", complete: true });
    if (result.status !== "read-only") throw new Error("expected history");
    expect(result.items.map((entry) => entry.status)).toEqual(["REFUNDED", "PENDING", "COMPLETED"]);
  });

  it("does not consult the archive after unauthenticated or malformed actor", async () => {
    const g = gateway();
    for (const data of [null, { ...actor, sessionFence: "" }, { ...actor, nativeAccountId: -1 }]) {
      g.authenticate.mockResolvedValueOnce(data);
      await expect(check(g)).resolves.toEqual({ status: "not_authenticated" });
    }
    expect(g.readBoundRows).not.toHaveBeenCalled();
  });

  it.each([
    { ...ledger, nativeAccountId: 11 },
    { ...ledger, legacyOwnerIds: [] },
    { ...ledger, legacyOwnerIds: [11, 11] },
    { ...ledger, rows: [{ ...row, ownerId: 44 }] },
    { ...ledger, rows: [row, row] },
    { ...ledger, rows: [{ ...row, createdAt: "2026-02-31T10:00:00Z" }] },
    { ...ledger, stamp: { ...stamp, generation: 0 } },
    { ...ledger, rows: [{ ...row, paymentUrl: "https://test.invalid" }] },
    { ...ledger, rows: Array.from({ length: 21 }, (_, index) => ({ ...row, id: index + 1 })) },
  ])("returns no rows on invalid, ambiguous, or foreign projection", async (input) => {
    const g = gateway();
    g.readBoundRows.mockResolvedValue(input);
    await expect(check(g)).resolves.toEqual({ status: "unavailable" });
    expect(g.authorizeRelease).not.toHaveBeenCalled();
  });

  it.each([["session-closed", "not_authenticated"], ["archive-stale", "unavailable"]])(
    "suppresses already-read rows when release says %s", async (result, status) => {
      const g = gateway();
      g.authorizeRelease.mockResolvedValue(result);
      await expect(check(g)).resolves.toEqual({ status });
    },
  );

  it("fails closed for read/release failures and no matching bound snapshot", async () => {
    const g = gateway();
    g.readBoundRows.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("offline"));
    g.authorizeRelease.mockRejectedValueOnce(new Error("unavailable"));
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(check(g)).resolves.toEqual({ status: "unavailable" });
    }
  });
});
