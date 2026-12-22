import { randomUUID } from "node:crypto";
import type { NativeRenewalIntent, NativeRenewalJournal } from "./native-renewal-rehearsal";

type Query = (sql: string, values: readonly (string | number)[]) => Promise<readonly Record<string, unknown>[]>;

type Lookup =
  | { kind: "missing" | "conflict" | "do_not_resend" }
  | { kind: "confirmed"; orderId: number };

function orderId(raw: unknown) {
  const value = typeof raw === "string" && /^[1-9][0-9]{0,15}$/u.test(raw) ? Number(raw) : raw;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

// This uses the isolated renewal journal, never the application DB or the NEW journal's write API.
export function makeNativeRenewalPostgresRehearsal(query: Query, connector: string): NativeRenewalJournal & {
  findOperation(i: NativeRenewalIntent): Promise<Lookup>;
} {
  if (process.env.NODE_ENV !== "test" || !/^[a-z][a-z0-9-]{0,62}$/u.test(connector)) {
    throw new Error("Native renewal journal is an isolated test adapter");
  }
  const key = (i: NativeRenewalIntent) => [connector, i.accountId, i.operationId];
  const terms = (i: NativeRenewalIntent) => [i.subscriptionId, i.planId, i.durationDays, i.amountMinor, i.currency];
  return {
    async findOperation(i) {
      const rows = await query(
        "SELECT * FROM cleanpay_native_renewal_rehearsal.lookup($1,$2,$3,$4,$5,$6,$7,$8)",
        [...key(i), ...terms(i)],
      );
      if (rows.length !== 1) return { kind: "do_not_resend" };
      const row = rows[0], id = orderId(row.confirmed_order_id);
      if (row.decision === "MISSING" && row.confirmed_order_id === null) return { kind: "missing" };
      if (row.decision === "REQUEST_CONFLICT") return { kind: "conflict" };
      return row.decision === "ALREADY_CONFIRMED" && id !== null
        ? { kind: "confirmed", orderId: id } : { kind: "do_not_resend" };
    },
    async claim(i) {
      const claimId = randomUUID();
      const rows = await query(
        "SELECT * FROM cleanpay_native_renewal_rehearsal.claim($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [...key(i), claimId, ...terms(i)],
      );
      if (rows.length !== 1) return { kind: "do_not_resend" };
      const row = rows[0], id = orderId(row.confirmed_order_id);
      if (row.decision === "DISPATCH_ONCE" && row.confirmed_order_id === null) return { kind: "dispatch_once", claimId };
      if (row.decision === "REQUEST_CONFLICT") return { kind: "conflict" };
      return row.decision === "ALREADY_CONFIRMED" && id !== null
        ? { kind: "already_confirmed", orderId: id } : { kind: "do_not_resend" };
    },
    async markUnknown(i, claimId) {
      await query("SELECT cleanpay_native_renewal_rehearsal.mark_unknown($1,$2,$3,$4)", [...key(i), claimId]);
    },
    async confirmDirectReceipt(i, claimId, id) {
      if (orderId(id) === null) return false;
      const rows = await query(
        "SELECT cleanpay_native_renewal_rehearsal.confirm_direct_receipt($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS confirmed",
        [...key(i), claimId, id, ...terms(i)],
      );
      return rows.length === 1 && rows[0].confirmed === true;
    },
  };
}
