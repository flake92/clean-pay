import type { NativeRenewalIntent, NativeRenewalJournal } from "./native-renewal-rehearsal";

type Kind = "RENEW" | "CHANGE";
type Read = { kind: "missing" | "conflict" | "do_not_resend" } | { kind: "confirmed"; orderId: number };
type Query = (sql: string, values: readonly (string | number)[]) => Promise<readonly Record<string, unknown>[]>;
type IsolatedJournal = NativeRenewalJournal & { findOperation(intent: NativeRenewalIntent): Promise<Read> };

export type IsolatedCompletionProof = Readonly<{
  accountId: number;
  subscriptionId: number;
  orderId: number;
  kind: Kind;
  payment: "PENDING" | "PAID";
  entitlement: "MISSING" | "APPLIED";
}>;

/** The caller models independent payment and entitlement reads. Never mount this rehearsal in the application. */
export function isolatedSubscriptionLifecycle(
  journal: IsolatedJournal, query: Query, connector: string, kind: Kind,
) {
  if (process.env.NODE_ENV !== "test" || !/^[a-z][a-z0-9-]{0,62}$/u.test(connector)
    || (kind !== "RENEW" && kind !== "CHANGE")) {
    throw Error("Subscription lifecycle is restricted to tests");
  }
  const key = (intent: NativeRenewalIntent) => [
    connector, intent.subscriptionId, intent.accountId, intent.operationId, kind,
  ] as const;

  const wrapped: IsolatedJournal = {
    findOperation: intent => journal.findOperation(intent),
    async claim(intent) {
      const prior = await journal.findOperation(intent);
      if (prior.kind === "confirmed") {
        return Number.isSafeInteger(prior.orderId) && prior.orderId > 0
          ? { kind: "already_confirmed", orderId: prior.orderId } : { kind: "do_not_resend" };
      }
      if (prior.kind === "conflict") return { kind: "conflict" };
      if (prior.kind === "do_not_resend") {
        await query("SELECT cleanpay_subscription_lifecycle_rehearsal.record_blocked($1,$2,$3,$4,$5)", key(intent));
        return { kind: "do_not_resend" };
      }
      const rows = await query(
        "SELECT cleanpay_subscription_lifecycle_rehearsal.reserve($1,$2,$3,$4,$5) AS won",
        key(intent),
      );
      return rows.length === 1 && rows[0].won === true ? journal.claim(intent) : { kind: "do_not_resend" };
    },
    markUnknown: (intent, claimId) => journal.markUnknown(intent, claimId),
    confirmDirectReceipt: (intent, claimId, orderId) => journal.confirmDirectReceipt(intent, claimId, orderId),
  };

  return {
    journal: wrapped,
    async releaseApplied(intent: NativeRenewalIntent, proof: IsolatedCompletionProof) {
      if (proof.payment !== "PAID" || proof.entitlement !== "APPLIED"
        || proof.accountId !== intent.accountId || proof.subscriptionId !== intent.subscriptionId
        || proof.kind !== kind || !Number.isSafeInteger(proof.orderId) || proof.orderId <= 0) return false;
      const prior = await journal.findOperation(intent);
      if (prior.kind !== "confirmed" || prior.orderId !== proof.orderId) return false;
      const rows = await query(
        "SELECT cleanpay_subscription_lifecycle_rehearsal.settle_applied($1,$2,$3,$4,$5,$6) AS settled",
        [...key(intent), proof.orderId],
      );
      return rows.length === 1 && rows[0].settled === true;
    },
  };
}
