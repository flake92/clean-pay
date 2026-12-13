import { createHmac } from "node:crypto";
import { Client } from "pg";

const fixtureReader = "cleanpay_referral_alias_fixture_reader";
const fixtureDatabase = /^cleanpay_native_merge_exclusive_[0-9]{4}$/u;
const oldCode = /^[A-Za-z0-9]{17,64}$/u;
const currentCode = /^[A-Za-z0-9]{3,16}$/u;
const bareHttps = /^https:\/\/[a-z0-9][a-z0-9.-]{0,117}[a-z0-9]$/u;

function configuration(origin: string) {
  if (process.env.NODE_ENV === "production" || process.env.CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING !== "true") return null;
  const secret = process.env.CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING_KEY ?? "";
  const epoch = process.env.CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING_GENERATION ?? "";
  const generation = Number(epoch);
  if (!bareHttps.test(origin) || !/^[0-9a-f]{64}$/u.test(secret)
    || !/^[1-9][0-9]{0,14}$/u.test(epoch) || !Number.isSafeInteger(generation)) return null;
  try {
    const url = new URL(process.env.CLEAN_PAY_V1_REFERRAL_ALIASES_STAGING_DB_URL ?? "");
    const database = url.pathname.slice(1);
    if (!["postgresql:", "postgres:"].includes(url.protocol) || url.hostname !== "127.0.0.1"
      || !url.port || url.username !== fixtureReader || !url.password || !fixtureDatabase.test(database)
      || url.search || url.hash) return null;
    return { connectionString: url.href, database, generation, secret };
  } catch {
    return null;
  }
}

// The caller must pass a code from a verified attribution cookie, never a body or header value.
// Short codes bypass this staging-only compatibility rule.
export async function resolveStagingReferralAlias(code: string, origin: string): Promise<string | null> {
  if (!oldCode.test(code)) return null;
  const config = configuration(origin);
  if (!config) return null;
  const digest = createHmac("sha256", Buffer.from(config.secret, "hex"))
    .update(JSON.stringify(["cleanpay-referral-alias-staging-v1", config.generation, origin, code]))
    .digest();
  const client = new Client({
    connectionString: config.connectionString, connectionTimeoutMillis: 2000, statement_timeout: 2200,
    query_timeout: 3000, application_name: "cleanpay-referral-alias-fixture",
  });
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const scope = await client.query("SELECT current_database() AS database, current_user AS role");
    if (scope.rows.length !== 1 || scope.rows[0].database !== config.database || scope.rows[0].role !== fixtureReader) return null;
    const result = await client.query(
      "SELECT cp_ref_alias_staging.lookup_code($1::bigint,$2::text,$3::bytea) AS code",
      [config.generation, origin, digest],
    );
    const value: unknown = result.rows[0]?.code;
    return result.rows.length === 1 && typeof value === "string" && currentCode.test(value) ? value : null;
  } catch {
    return null;
  } finally {
    try { await client.end(); } catch { /* No credentials, scope or codes enter logs. */ }
  }
}
