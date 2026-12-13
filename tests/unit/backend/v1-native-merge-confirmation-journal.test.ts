import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), query: vi.fn() }));
vi.mock("@/backend/database/prisma", () => ({
  prisma: { $executeRaw: mocks.execute, $queryRaw: mocks.query },
}));
import {
  claimNativeMergeConfirmation,
  readNativeMergeConfirmation,
  recordNativeMergeDispatchOutcome,
} from "@/backend/integrations/remnashop/native-merge-confirmation-journal";

const id = { attemptHash: "a".repeat(64), pairHash: "b".repeat(64) };

describe("native merge confirmation journal adapter", () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it("does not grant a claim on any conflict", async () => {
    mocks.execute.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect(await claimNativeMergeConfirmation(id)).toBe(true);
    expect(await claimNativeMergeConfirmation(id)).toBe(false);
    expect(mocks.execute.mock.calls[0].slice(1)).toEqual([id.attemptHash,id.pairHash]);
  });
  it("writes only one dispatch outcome for the scoped claim", async () => {
    mocks.execute.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect(await recordNativeMergeDispatchOutcome(id,"UNCERTAIN")).toBe(true);
    expect(await recordNativeMergeDispatchOutcome(id,"ACKNOWLEDGED")).toBe(false);
    expect(mocks.execute.mock.calls[0].slice(1)).toEqual(["UNCERTAIN",id.attemptHash,id.pairHash]);
    expect(mocks.execute.mock.calls[0][0].join("")).toContain("AND \"status\" = 'CLAIMED'");
  });
  it("rejects malformed or bare identity references before any statement", async () => {
    const malformed = { ...id, pairHash:"mail@fixture.invalid" };
    await expect(claimNativeMergeConfirmation(malformed)).rejects.toThrow("Invalid native merge journal scope");
    await expect(recordNativeMergeDispatchOutcome(malformed,"ACKNOWLEDGED")).rejects.toThrow("Invalid native merge journal scope");
    await expect(readNativeMergeConfirmation(malformed)).rejects.toThrow("Invalid native merge journal scope");
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it("exposes only the exact scoped discrete state, not journal details", async () => {
    mocks.query.mockResolvedValueOnce([{status:"UNCERTAIN"}]).mockResolvedValueOnce([]).mockResolvedValueOnce([{status:"invalid"}]);
    expect(await readNativeMergeConfirmation(id)).toBe("UNCERTAIN");
    expect(await readNativeMergeConfirmation(id)).toBeNull();
    await expect(readNativeMergeConfirmation(id)).rejects.toThrow("Unrecognized native merge journal state");
    expect(mocks.query.mock.calls[0].slice(1)).toEqual([id.attemptHash,id.pairHash]);
  });
  it("propagates lost database confirmation instead of granting dispatch", async () => {
    mocks.execute.mockRejectedValueOnce(new Error("operation outcome unknown"));
    await expect(claimNativeMergeConfirmation(id)).rejects.toThrow("operation outcome unknown");
  });
});
