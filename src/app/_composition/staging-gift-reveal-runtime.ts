import { Client } from "pg";
import { z } from "zod";
import { fixtureGiftEnvelope, fixtureGiftKeys, openFixtureGift } from "./staging-gift-envelope";
const dbName = "cleanpay_gift_checkout_staging";
const role = "cleanpay_gift_fixture_reader";
type Actor = { accountId: number; origin: string; stillCurrent: () => Promise<boolean> };
const rowSchema = z.object({
  external_id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u),
  sealed_code: fixtureGiftEnvelope,
  expires_at_ms: z.string().regex(/^[1-9][0-9]{0,15}$/u),
}).strict();

export function fixtureRevealConnection(text: string) {
  try {
    const u = new URL(text);
    return ["postgresql:","postgres:"].includes(u.protocol) && u.hostname === "127.0.0.1"
      && u.username === role && u.pathname === "/" + dbName && u.password && u.port && !u.search && !u.hash ? u.href : null;
  } catch { return null; }
}

export async function revealFixtureGift(actor: Actor, operationId: string) {
  const connectionString = fixtureRevealConnection(process.env.CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL_DB_URL ?? "");
  const keys = fixtureGiftKeys(process.env.CLEAN_PAY_V1_GIFT_FIXTURE_ENCRYPT_KEY ?? "", process.env.CLEAN_PAY_V1_GIFT_FIXTURE_LOOKUP_KEY ?? "");
  if (process.env.NODE_ENV === "production" || process.env.CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL !== "true" || !connectionString || !keys) {
    return { status:"unavailable" } as const;
  }
  const client = new Client({ connectionString, connectionTimeoutMillis: 2500, statement_timeout: 3000,
    query_timeout: 4200, application_name: "clean-pay-gift-reveal-fixture" });
  try {
    if (!await actor.stillCurrent()) return { status:"unauthorized" } as const;
    await client.connect();
    const bound = await client.query("SELECT current_database() AS database, current_user AS role");
    if (bound.rows.length !== 1 || bound.rows[0].database !== dbName || bound.rows[0].role !== role) {
      return { status:"unavailable" } as const;
    }
    const result = await client.query("SELECT external_id,sealed_code,expires_at_ms::text FROM cleanpay_gift_checkout_staging.read_own_fixture_envelope($1,$2,$3)",
      [actor.origin,actor.accountId,operationId]);
    if (!await actor.stillCurrent()) return { status:"unauthorized" } as const;
    if (result.rows.length !== 1) return { status:"not-found" } as const;
    const row = rowSchema.parse(result.rows[0]);
    const expiresAt = Number(row.expires_at_ms);
    const code = openFixtureGift(row.sealed_code,{ origin:actor.origin,ownerId:actor.accountId,operationId,externalId:row.external_id },keys);
    if (!await actor.stillCurrent()) return { status:"unauthorized" } as const;
    if (!code || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return { status:"not-found" } as const;
    return { status:"ready", code } as const;
  } catch { return { status:"unavailable" } as const; }
  finally { try { await client.end(); } catch { /* Do not leak credentials or envelope data. */ } }
}
