import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pg = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn(), init: vi.fn() }));
vi.mock("pg", () => ({
  Client: class {
    constructor(opts: unknown) { pg.init(opts); }
    connect = pg.connect;
    query = pg.query;
    end = pg.end;
  },
}));
import { resolveStagingReferralAlias } from "@/backend/integrations/referral/staging-referral-alias-store";
const code = "HistoricLongCaseCode17";
const origin = "https://alias.fixture.invalid";
const fixtureRole = "cleanpay_referral_alias_fixture_reader";
const database = "cleanpay_native_merge_exclusive_1243";
const url = "postgres://" + fixtureRole + ":fixture@127.0.0.1:43024/" + database;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING", "true");
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING_KEY", "a".repeat(64));
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING_GENERATION", "7");
  vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING_DB_URL", url);
  pg.query.mockImplementation(async (sql: string) => {
    if (sql === "BEGIN READ ONLY") return { rows: [] };
    if (sql.startsWith("SELECT current_database")) return { rows: [{database, role: fixtureRole}] };
    return { rows: [{ code: "Target123" }] };
  });
});

afterEach(() => vi.unstubAllEnvs());

describe("staging referral alias database", () => {
  it("uses only a case-sensitive keyed tag and bound origin/generation", async () => {
    expect(await resolveStagingReferralAlias(code, origin)).toBe("Target123");
    expect(await resolveStagingReferralAlias(code.toLowerCase(), origin)).toBe("Target123");
    const calls = pg.query.mock.calls.filter(([sql]) => sql.includes("lookup_code"));
    expect(calls).toHaveLength(2);
    expect(calls[0][1].slice(0, 2)).toEqual([7, origin]);
    expect(calls[0][1][2]).toBeInstanceOf(Buffer);
    expect(calls[0][1][2]).toHaveLength(32);
    expect(calls[0][1][2].equals(calls[1][1][2])).toBe(false);
    expect(JSON.stringify(calls)).not.toContain(code);
    expect(pg.end).toHaveBeenCalledTimes(2);
  });

  it("cannot connect from production, disabled configuration, invalid source or off-host DSN", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(await resolveStagingReferralAlias(code, origin)).toBeNull();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING", "false");
    expect(await resolveStagingReferralAlias(code, origin)).toBeNull();
    vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING", "true");
    expect(await resolveStagingReferralAlias("Short", origin)).toBeNull();
    expect(await resolveStagingReferralAlias(code, origin + "/x")).toBeNull();
    vi.stubEnv("CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING_DB_URL", url.replace("127.0.0.1", "other.fixture.invalid"));
    expect(await resolveStagingReferralAlias(code, origin)).toBeNull();
    expect(pg.init).not.toHaveBeenCalled();
  });

  it("rejects a wrong database role and never sends the keyed alias query", async () => {
    pg.query.mockImplementation(async (sql: string) => ({
      rows: sql.startsWith("SELECT current_database") ? [{ database, role: "wrong" }] : [],
    }));
    expect(await resolveStagingReferralAlias(code, origin)).toBeNull();
    expect(pg.query.mock.calls.some(([sql]) => sql.includes("lookup_code"))).toBe(false);
    expect(pg.end).toHaveBeenCalledTimes(1);
  });

  it("fails closed on no match, invalid result or isolated connection error", async () => {
    pg.query.mockImplementation(async (sql: string) =>
      ({ rows: sql.startsWith("SELECT current_database") ? [{database, role: fixtureRole}] : [{code: "not-an-active-mapping"}] }));
    expect(await resolveStagingReferralAlias(code, origin)).toBeNull();
    pg.connect.mockRejectedValueOnce(Error("test-only connection failure"));
    expect(await resolveStagingReferralAlias(code, origin)).toBeNull();
    expect(pg.end).toHaveBeenCalledTimes(2);
  });
});
