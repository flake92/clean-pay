import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn(), options: vi.fn() }));
vi.mock("pg", () => ({
  Client: class {
    constructor(options: unknown) { mocked.options(options); }
    connect = mocked.connect;
    query = mocked.query;
    end = mocked.end;
  },
}));
import { stagingLegacyArchiveStore } from "@/backend/integrations/remnashop/staging-legacy-archive-store";

const url = "postgresql://cleanpay_archive_fixture_reader:test@127.0.0.1:5433/cleanpay_archive_cabinet_staging";
const scope = [{ database: "cleanpay_archive_cabinet_staging", role: "cleanpay_archive_fixture_reader" }];
const stamp = { target: "cleanpay-archive-staging", generation: 1, archiveSha256: "a".repeat(64), importSha256: "b".repeat(64) };
const ledger = { stamp, nativeAccountId: 7, legacyOwnerIds: [11], complete: true, rows: [] };

describe("staging archive database boundary", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("CLEAN_PAY_V1_ARCHIVE_STAGING", "true");
    vi.stubEnv("CLEAN_PAY_V1_ARCHIVE_STAGING_DB_URL", url);
    mocked.query.mockImplementation(async (statement: string) => {
      if (statement.startsWith("SELECT current_database")) return { rows: scope };
      if (statement.includes("read_projection")) return { rows: [{ snapshot: ledger }] };
      if (statement.includes("projection_current")) return { rows: [{ current: true }] };
      return { rows: [] };
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("does not construct a client in production, by default or on unapproved DSNs", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(stagingLegacyArchiveStore()).toBeNull();
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("CLEAN_PAY_V1_ARCHIVE_STAGING", "");
    expect(stagingLegacyArchiveStore()).toBeNull();
    vi.stubEnv("CLEAN_PAY_V1_ARCHIVE_STAGING", "true");
    for (const candidate of ["invalid", url.replace("127.0.0.1", "external.test"), url.replace("fixture_reader", "owner"), url + "?x=1"]) {
      vi.stubEnv("CLEAN_PAY_V1_ARCHIVE_STAGING_DB_URL", candidate);
      expect(stagingLegacyArchiveStore()).toBeNull();
    }
    expect(mocked.options).not.toHaveBeenCalled();
  });

  it("connects as the bound role, limits duration, and only calls parameterized read methods", async () => {
    const store = stagingLegacyArchiveStore()!;
    await expect(store.readBoundRows(7, 20)).resolves.toEqual(ledger);
    await expect(store.isCurrent(7, stamp)).resolves.toBe(true);
    expect(mocked.options).toHaveBeenCalledWith(expect.objectContaining({ connectionTimeoutMillis: 2000, statement_timeout: 2500 }));
    expect(mocked.query.mock.calls.filter(([statement]) => statement === "BEGIN READ ONLY")).toHaveLength(2);
    expect(mocked.query).toHaveBeenCalledWith(expect.stringContaining("read_projection"), [7, 20]);
    expect(mocked.query).toHaveBeenCalledWith(expect.stringContaining("projection_current"),
      [7, 1, stamp.target, stamp.archiveSha256, stamp.importSha256]);
    expect(mocked.end).toHaveBeenCalledTimes(2);
  });

  it("fails closed on role mismatch, returned foreign identity, stale stamp and connection failure", async () => {
    const store = stagingLegacyArchiveStore()!;
    mocked.query.mockResolvedValueOnce({ rows: [{ ...scope[0], role: "owner" }] });
    await expect(store.readBoundRows(7, 20)).resolves.toBeNull();
    await expect(store.readBoundRows(8, 20)).resolves.toBeNull();
    await expect(store.isCurrent(7, { ...stamp, target: "foreign" })).resolves.toBe(false);
    mocked.connect.mockRejectedValueOnce(new Error("synthetic disconnect"));
    await expect(store.isCurrent(7, stamp)).resolves.toBe(false);
  });
});
