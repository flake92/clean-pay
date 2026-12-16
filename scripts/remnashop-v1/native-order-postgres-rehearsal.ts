import { randomUUID } from "node:crypto";
import { type NativeOrderIntent, type NativeOrderJournal } from "./native-checkout-rehearsal";

type Query = (sql: string, values: readonly (string | number)[]) => Promise<readonly Record<string, unknown>[]>;

type Lookup =
  | { kind: "missing" | "conflict" | "do_not_resend" }
  | { kind: "confirmed"; orderId: number };

const connectorPattern = /^[a-z][a-z0-9-]{0,62}$/u;

function orderId(raw: unknown) {
  const value = typeof raw === "string" && /^[1-9][0-9]{0,15}$/u.test(raw) ? Number(raw) : raw;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

// Do not import this from an application route or point it at a working database.
export function makeNativeOrderPostgresRehearsal(query: Query, connector: string): NativeOrderJournal & {
  findOperation(intent: NativeOrderIntent): Promise<Lookup>;
} {
  if (process.env.NODE_ENV !== "test" || !connectorPattern.test(connector)) {
    throw new Error("Native order journal is an isolated test adapter");
  }
  const key = (i: NativeOrderIntent) => [connector, i.accountId, i.operationId];
  const terms = (i: NativeOrderIntent) => [i.planId, i.durationDays, i.amountMinor, i.currency];
  return {
    async findOperation(i) {
      // Pure read. A checkout validates the current quote before creating the first claim.
      const rows = await query(
        `SELECT CASE
           WHEN (plan_id, duration_days, amount_minor, currency)
                IS DISTINCT FROM ($4::integer, $5::integer, $6::bigint, $7::text) THEN 'REQUEST_CONFLICT'
           WHEN state = 'ORDER_CONFIRMED' THEN 'ALREADY_CONFIRMED'
           ELSE 'DO_NOT_RESEND'
         END AS decision, CASE WHEN state = 'ORDER_CONFIRMED'
            AND (plan_id, duration_days, amount_minor, currency) =
                ($4::integer, $5::integer, $6::bigint, $7::text) THEN order_id END AS confirmed_order_id
         FROM cleanpay_native_order_rehearsal.dispatch
         WHERE connector = $1 AND account_id = $2 AND operation_id = $3`,
        [...key(i), ...terms(i)],
      );
      if (rows.length === 0) return { kind: "missing" };
      if (rows.length !== 1) return { kind: "do_not_resend" };
      const row = rows[0];
      if (row.decision === "REQUEST_CONFLICT") return { kind: "conflict" };
      const id = orderId(row.confirmed_order_id);
      return row.decision === "ALREADY_CONFIRMED" && id !== null
        ? { kind: "confirmed", orderId: id } : { kind: "do_not_resend" };
    },
    async claim(i) {
      const claimId = randomUUID();
      const rows = await query(
        "SELECT * FROM cleanpay_native_order_rehearsal.claim($1,$2,$3,$4,$5,$6,$7,$8)",
        [...key(i), claimId, ...terms(i)],
      );
      if (rows.length !== 1) return { kind: "do_not_resend" };
      const row = rows[0];
      if (row.decision === "DISPATCH_ONCE" && row.confirmed_order_id === null) return { kind: "dispatch_once", claimId };
      if (row.decision === "REQUEST_CONFLICT") return { kind: "conflict" };
      const id = orderId(row.confirmed_order_id);
      return row.decision === "ALREADY_CONFIRMED" && id !== null
        ? { kind: "already_confirmed", orderId: id } : { kind: "do_not_resend" };
    },
    async markUnknown(i, claimId) {
      await query("SELECT cleanpay_native_order_rehearsal.mark_unknown($1,$2,$3,$4)", [...key(i), claimId]);
    },
    async confirmDirectReceipt(i, claimId, id) {
      if (orderId(id) === null) return false;
      const rows = await query(
        "SELECT cleanpay_native_order_rehearsal.confirm_direct_receipt($1,$2,$3,$4,$5,$6,$7,$8,$9) AS confirmed",
        [...key(i), claimId, id, ...terms(i)],
      );
      return rows.length === 1 && rows[0].confirmed === true;
    },
  };
}
