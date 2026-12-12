import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { fixtureGiftKeys, fixtureGiftClaimDigest } from "./staging-gift-envelope";

const dbName = "cleanpay_gift_checkout_staging";
const role = "cleanpay_gift_fixture_claim";
type Actor = { accountId: number; origin: string; stillCurrent: () => Promise<boolean> };
type Input = { operationId: string; code: string };

export function fixtureRedeemConnection(raw: string) {
  try {
    const u = new URL(raw);
    return ["postgresql:","postgres:"].includes(u.protocol) && u.hostname === "127.0.0.1"
      && u.username === role && u.pathname === "/" + dbName && u.password && u.port && !u.search && !u.hash ? u.href : null;
  } catch { return null; }
}

export async function redeemFixtureGift(actor: Actor, input: Input) {
  const connectionString = fixtureRedeemConnection(process.env.CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM_DB_URL ?? "");
  const keys = fixtureGiftKeys(process.env.CLEAN_PAY_V1_GIFT_FIXTURE_ENCRYPT_KEY ?? "",process.env.CLEAN_PAY_V1_GIFT_FIXTURE_LOOKUP_KEY ?? "");
  if (process.env.NODE_ENV === "production" || process.env.CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM !== "true" || !connectionString || !keys) return "unavailable";
  const digest = fixtureGiftClaimDigest(input.code,actor.origin,keys);
  if (!digest) return "NOT_AVAILABLE";
  const db = new Client({connectionString,connectionTimeoutMillis:2500,statement_timeout:3000,
    query_timeout:4200,application_name:"clean-pay-gift-redeem-fixture"});
  try {
    await db.connect();
    const bound = await db.query("SELECT current_database() AS database, current_user AS role");
    if (bound.rows.length !== 1 || bound.rows[0].database !== dbName || bound.rows[0].role !== role) return "unavailable";
    if (!await actor.stillCurrent()) return "unauthorized";
    const result = await db.query("SELECT cleanpay_gift_claim_staging.redeem_fixture_gift($1,$2,$3,$4,$5) AS verdict",
      [actor.origin,digest,actor.accountId,input.operationId,randomUUID()]);
    if (!await actor.stillCurrent()) return "unauthorized";
    const verdict: unknown = result.rows.length === 1 ? result.rows[0].verdict : undefined;
    return verdict === "RECORDED" || verdict === "NOT_AVAILABLE" ? verdict : "unavailable";
  } catch { return "unavailable"; }
  finally { try { await db.end(); } catch { /* No sensitive data in logs. */ } }
}
