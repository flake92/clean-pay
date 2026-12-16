// RemnaShop v1 checkout dispatch; the caller owns authorization, durable storage and transport.
export type NativeOrderProfile =
  | { currency: "USD"; gateway: "HELEKET" }
  | { currency: "RUB"; gateway: "YOOKASSA" };

export function isNativeOrderProfile(value: unknown): value is NativeOrderProfile {
  if (!value || typeof value !== "object") return false;
  const profile = value as { currency?: unknown; gateway?: unknown };
  return (profile.currency === "USD" && profile.gateway === "HELEKET")
    || (profile.currency === "RUB" && profile.gateway === "YOOKASSA");
}

export type NativeOrderIntent = NativeOrderProfile & {
  accountId: number;
  operationId: string;
  planId: number;
  durationDays: number;
  amountMinor: number;
};

type Claim =
  | { kind: "dispatch_once"; claimId: string }
  | { kind: "already_confirmed"; orderId: number }
  | { kind: "conflict" | "do_not_resend" };

export type NativeOrderJournal = {
  // Durable and atomic; an existing dispatch is never rearmed.
  claim(intent: NativeOrderIntent): Promise<Claim>;
  markUnknown(intent: NativeOrderIntent, claimId: string): Promise<void>;
  confirmDirectReceipt(intent: NativeOrderIntent, claimId: string, orderId: number): Promise<boolean>;
};

export type NativeOrderGateway = {
  // Both methods use the same authenticated native user, not browser-supplied identity.
  // createOnce is exactly one POST, never an SDK or intermediary retry.
  createOnce(intent: NativeOrderIntent): Promise<unknown>;
  readOwnOrder(accountId: number, orderId: number): Promise<unknown>;
};

export type NativeOrderOutcome =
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

// The two rehearsal currencies have two minor decimal places. Never round.
export function nativeTwoDecimalMinor(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,14}(?:\.\d{1,12})?$/u.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  if (/[^0]/u.test(fraction.slice(2))) return null;
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

function proveOwnOrder(raw: unknown, orderId: number, intent: NativeOrderIntent) {
  const r = object(raw);
  return r?.id === orderId && r.plan_id === intent.planId && r.duration_days === intent.durationDays
    && r.currency === intent.currency && r.gateway_type === intent.gateway
    && r.purchase_type === "NEW" && r.target_subscription_id === null
    && r.status === "PENDING" && nativeTwoDecimalMinor(r.final_price) === intent.amountMinor;
}

export async function dispatchNativeOrder(
  intent: NativeOrderIntent, journal: NativeOrderJournal, gateway: NativeOrderGateway,
): Promise<NativeOrderOutcome> {
  if (!positive(intent.accountId, MAX_INT) || !positive(intent.planId, MAX_INT)
    || !positive(intent.durationDays, MAX_INT) || !positive(intent.amountMinor)
    || !UUID.test(intent.operationId) || !isNativeOrderProfile(intent)) {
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
