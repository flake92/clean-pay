import { Client } from "pg";
import { z } from "zod";
import { startNativeGiftInvoice } from "@/application/payments/start-native-gift-invoice";

const role = "cleanpay_gift_checkout_dispatch";
const database = "cleanpay_gift_checkout_staging";
const providerAccount = "fixture-only-provider";
const invoice = /^[a-zA-Z0-9._:-]{1,128}$/u;
type VerifiedActor = { origin: string; accountId: number; stillCurrent: () => Promise<boolean> };
type Selection = { operationId: string; quoteHash: string };

export function fixtureCheckoutConnection(value: string) {
  try {
    const url = new URL(value);
    if (!["postgresql:", "postgres:"].includes(url.protocol) || url.hostname !== "127.0.0.1"
      || url.username !== role || url.pathname !== "/" + database || !url.password || !url.port
      || url.search || url.hash) return null;
    return url.href;
  } catch { return null; }
}

const quoteRow = z.object({
  price_minor: z.string().regex(/^[1-9][0-9]{0,18}$/u), currency: z.string().regex(/^[A-Z]{3}$/u),
  valid_until_ms: z.string().regex(/^[1-9][0-9]{0,15}$/u),
}).strict();
const state = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("SEND_ONCE"), external: z.null() }),
  z.object({ decision: z.literal("DO_NOT_RESEND"), external: z.null() }),
  z.object({ decision: z.literal("CONFLICT"), external: z.null() }),
  z.object({ decision: z.literal("REPLAY"), external: z.string().regex(invoice) }),
]);

/** Local staging simulator. No real payment provider/network request is available here. */
export async function beginFixtureGiftCheckout(actor: VerifiedActor, selection: Selection) {
  const connectionString = fixtureCheckoutConnection(process.env.CLEAN_PAY_V1_GIFT_FIXTURE_DB_URL ?? "");
  if (process.env.NODE_ENV === "production" || process.env.CLEAN_PAY_V1_GIFT_FIXTURE_CHECKOUT !== "true"
    || !connectionString) return { status: "unavailable" } as const;
  const client = new Client({ connectionString, statement_timeout: 3000, query_timeout: 4200,
    connectionTimeoutMillis: 2500, application_name: "clean-pay-gift-checkout-fixture" });
  try {
    await client.connect();
    const identity = await client.query("SELECT current_database() AS database, current_user AS role");
    if (identity.rows.length !== 1 || identity.rows[0].database !== database || identity.rows[0].role !== role) {
      return { status: "unavailable" } as const;
    }
    const { operationId, quoteHash } = selection;
    const ownerId = actor.accountId;
    return await startNativeGiftInvoice({ origin: actor.origin, ownerId }, operationId, {
      now: Date.now,
      isCurrent: async scope => scope.ownerId === ownerId && scope.origin === actor.origin && await actor.stillCurrent(),
      loadTrustedQuote: async () => {
        const { rows } = await client.query(
          "SELECT price_minor,currency,valid_until_ms::text FROM cleanpay_gift_checkout_staging.read_fixture_quote($1,$2,$3,$4)",
          [actor.origin, ownerId, operationId, quoteHash]);
        if (rows.length !== 1) return null;
        const row = quoteRow.parse(rows[0]);
        return { origin: actor.origin, ownerId, operationId, quoteHash, minor: BigInt(row.price_minor),
          currency: row.currency, validUntil: Number(row.valid_until_ms), providerAccount };
      },
      reserveCommitted: async scope => {
        // Each call is its own PostgreSQL auto-committed statement. Do not wrap
        // this service in a transaction across the invoice dispatch boundary.
        const { rows } = await client.query(
          "SELECT decision,external FROM cleanpay_gift_checkout_staging.reserve_invoice($1,$2,$3,$4,$5,$6,$7)",
          [scope.origin,scope.ownerId,scope.operationId,scope.quoteHash,scope.minor.toString(),scope.currency,scope.providerAccount]);
        const parsed = state.parse(rows.length === 1 ? rows[0] : null);
        return parsed.decision === "REPLAY" ? { decision: parsed.decision, externalId: parsed.external } : { decision: parsed.decision };
      },
      createInvoiceOnce: async scope => ({ externalId: "fixture-" + scope.operationId, providerAccount,
        minor: scope.minor, currency: scope.currency }),
      bind: async (scope, external) => {
        const { rows } = await client.query("SELECT cleanpay_gift_checkout_staging.bind_invoice($1,$2,$3,$4,$5) AS ok",
          [scope.origin,scope.ownerId,scope.operationId,scope.providerAccount,external]);
        return rows.length === 1 && rows[0].ok === true;
      },
      hold: async scope => {
        const { rows } = await client.query("SELECT cleanpay_gift_checkout_staging.hold_invoice($1,$2,$3,$4) AS ok",
          [scope.origin,scope.ownerId,scope.operationId,scope.providerAccount]);
        return rows.length === 1 && rows[0].ok === true;
      },
    });
  } catch {
    return { status: "unavailable" } as const;
  } finally {
    try { await client.end(); } catch { /* No dispatch retry on a connection-close error. */ }
  }
}
