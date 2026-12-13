// Fixture only: fixed-term native CHANGE quote/order proof. Not wired to an application route.
export type NativeChangeIntent = {
  accountId: number;
  operationId: string;
  subscriptionId: number;
  planId: number;
  durationDays: number;
  amountMinor: number;
  currency: "USD";
  gateway: "HELEKET";
};

type Claim =
  | { kind: "dispatch_once"; claimId: string }
  | { kind: "already_confirmed"; orderId: number }
  | { kind: "conflict" | "do_not_resend" };

export type NativeChangeJournal = {
  // Durable and atomic; an existing dispatch is never rearmed.
  claim(intent: NativeChangeIntent): Promise<Claim>;
  markUnknown(intent: NativeChangeIntent, claimId: string): Promise<void>;
  confirmDirectReceipt(intent: NativeChangeIntent, claimId: string, orderId: number): Promise<boolean>;
};

export type NativeChangeGateway = {
  // Both methods use the same authenticated native user, not browser-supplied identity.
  // createOnce is exactly one POST, never an SDK or intermediary retry.
  createOnce(intent: NativeChangeIntent): Promise<unknown>;
  readOwnOrder(accountId: number, orderId: number): Promise<unknown>;
};

export type NativeChangeOutcome =
  | { kind: "order_confirmed"; orderId: number; replayed: boolean }
  | { kind: "invalid_intent" | "conflict" | "do_not_resend" | "unavailable" };

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const MAX_INT = 2_147_483_647;
const positive = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max;

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

// USD only in this rehearsal: reject fractions of a cent and never round a float.
function usdMinor(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,14}(?:\.\d{1,12})?$/u.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  if (/[^0]/u.test(fraction.slice(2))) return null;
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

function proveOwnOrder(raw: unknown, orderId: number, intent: NativeChangeIntent) {
  const r = object(raw);
  return r?.id === orderId && r.plan_id === intent.planId && r.duration_days === intent.durationDays
    && r.currency === intent.currency && r.gateway_type === intent.gateway
    && r.purchase_type === "CHANGE" && r.target_subscription_id === intent.subscriptionId
    && r.status === "PENDING" && usdMinor(r.final_price) === intent.amountMinor;
}

export async function dispatchNativeChange(
  intent: NativeChangeIntent, journal: NativeChangeJournal, gateway: NativeChangeGateway,
): Promise<NativeChangeOutcome> {
  if (!positive(intent.accountId, MAX_INT) || !positive(intent.planId, MAX_INT) || !positive(intent.subscriptionId, MAX_INT)
    || !positive(intent.durationDays, MAX_INT) || !positive(intent.amountMinor)
    || !UUID.test(intent.operationId) || intent.currency !== "USD" || intent.gateway !== "HELEKET") {
    return { kind: "invalid_intent" };
  }

  let first: Claim;
  try {
    first = await journal.claim(intent);
  } catch {
    // A database failure is not permission to dispatch.
    return { kind: "unavailable" };
  }
  if (first.kind === "already_confirmed") {
    return positive(first.orderId)
      ? { kind: "order_confirmed", orderId: first.orderId, replayed: true }
      : { kind: "do_not_resend" };
  }
  if (first.kind === "conflict" || first.kind === "do_not_resend") return { kind: first.kind };
  if (first.kind !== "dispatch_once" || !UUID.test(first.claimId)) return { kind: "do_not_resend" };
  const { claimId } = first;

  try {
    const direct = object(await gateway.createOnce(intent));
    const orderId = direct?.order_id;
    if (!positive(orderId)) throw new Error("Unusable native receipt");
    if (!proveOwnOrder(await gateway.readOwnOrder(intent.accountId, orderId), orderId, intent)) {
      throw new Error("Native receipt cannot be bound");
    }
    if (!await journal.confirmDirectReceipt(intent, claimId, orderId)) {
      throw new Error("Native receipt was not stored");
    }
    return { kind: "order_confirmed", orderId, replayed: false };
  } catch {
    try {
      await journal.markUnknown(intent, claimId);
    } catch {
      // The durable first claim is still not reusable. Never send another POST.
    }
    return { kind: "do_not_resend" };
  }
}
