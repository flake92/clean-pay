import type { NativeRenewalIntent, NativeRenewalJournal } from "./native-renewal-rehearsal";

type Read =
  | { kind: "missing" | "conflict" | "do_not_resend" }
  | { kind: "confirmed"; orderId: number };
type Query = (sql: string, values: readonly (string | number)[]) => Promise<readonly Record<string,unknown>[]>;
type IsolatedJournal = NativeRenewalJournal & { findOperation(intent: NativeRenewalIntent): Promise<Read> };

/** Use on both isolated test writers, never as a substitute for provider reconciliation. */
export function fenceNativeSubscriptionRehearsal(
  journal: IsolatedJournal, query: Query, connector: string, kind: "RENEW" | "CHANGE",
): IsolatedJournal {
  if (process.env.NODE_ENV !== "test" || !/^[a-z][a-z0-9-]{0,62}$/u.test(connector)
    || (kind !== "RENEW" && kind !== "CHANGE")) {
    throw Error("Subscription mutation fence is for an isolated rehearsal only");
  }
  return {
    findOperation: intent => journal.findOperation(intent),
    async claim(intent) {
      // Read the original owner/terms before reserving. A replay is not a new dispatch.
      const prior = await journal.findOperation(intent);
      if (prior.kind === "confirmed") {
        return Number.isSafeInteger(prior.orderId) && prior.orderId > 0
          ? { kind:"already_confirmed", orderId:prior.orderId } : { kind:"do_not_resend" };
      }
      if (prior.kind === "conflict" || prior.kind === "do_not_resend") return {kind:prior.kind};
      // The public core only dispatches after this reservation AND the original order journal succeed.
      // Keep the reservation even if the second write or the upstream response is lost.
      const rows = await query(
        "SELECT cleanpay_subscription_fence_rehearsal.reserve($1,$2,$3,$4,$5) AS reserved",
        [connector,intent.subscriptionId,intent.accountId,intent.operationId,kind],
      );
      return rows.length === 1 && rows[0].reserved === true ? journal.claim(intent) : {kind:"do_not_resend"};
    },
    markUnknown: (intent, claimId) => journal.markUnknown(intent,claimId),
    confirmDirectReceipt: (intent, claimId, orderId) => journal.confirmDirectReceipt(intent,claimId,orderId),
  };
}
