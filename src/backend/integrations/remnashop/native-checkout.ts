import { createHash } from "node:crypto";
import { z } from "zod";

import { cancelUpstreamResponseBody, readBoundedJsonFromUnknown } from "../http/upstream-http";

/**
 * Checkout against stock RemnaShop 1.2+.
 *
 * An order is only an offer to pay: money moves when the customer pays on the
 * provider's page. RemnaShop cancels an unpaid order named in
 * replaces_order_id and still honours a late payment for it. A lost answer is
 * therefore repaired by replacing the order it may have left behind, never by
 * blocking the plan. The one exception is a free order, delivered on creation.
 */
const id = z.number().int().min(1).max(2147483647);
const code = z.string().regex(/^[A-Z0-9_]{1,40}$/u);
const amount = z.string().max(48).regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u);

export const checkoutSelection = z.object({
  purchase_type: z.enum(["NEW", "RENEW", "CHANGE"]),
  plan_id: id,
  // 0 is an unlimited period
  duration_days: z.number().int().min(0).max(2147483647),
  currency: z.enum(["USD", "RUB", "XTR"]),
  gateway_type: code,
  payment_method: code.nullable(),
  subscription_id: id.nullable(),
  // A plan sold only by link is accepted only together with its code.
  plan_code: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u).optional(),
}).strict().refine(value => (value.purchase_type === "NEW") === (value.subscription_id === null)
  && (value.plan_code === undefined || value.purchase_type === "NEW"));
export type CheckoutSelection = z.infer<typeof checkoutSelection>;

export const checkoutOrder = z.object({
  operation_id: z.uuid(),
  selection: checkoutSelection,
  // Exactly the total the customer saw; RemnaShop refuses the order if it moved.
  expected_price: amount,
  customer_email: z.string().trim().max(255).email().nullable(),
}).strict();
export type CheckoutOrder = z.infer<typeof checkoutOrder>;

export type NativeSend = (path: string, init: { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: object; timeoutMs: number }) => Promise<Response>;
export type CheckoutStore = {
  /** false: the key is already taken. */
  reserve(key: string, value: string, seconds: number): Promise<boolean>;
  read(key: string): Promise<string | null>;
  write(key: string, value: string, seconds: number): Promise<void>;
  remove(key: string): Promise<void>;
};

export type CheckoutRefusal =
  | "session_ended" | "in_progress" | "operation_reused" | "price_changed" | "email_required"
  | "payments_disabled" | "limit_reached" | "plan_unavailable" | "method_unavailable"
  | "recurring_only" | "rejected" | "rate_limited" | "provider_unavailable" | "unavailable" | "check_subscriptions";
export type CheckoutOutcome =
  | { kind: "created"; orderId: number; paymentUrl: string | null }
  | { kind: CheckoutRefusal };

const methodRow = z.object({
  gateway_type: code, currency: z.string().max(8), method: code.nullable(), name: z.string().min(1).max(128),
  requires_email: z.boolean(), recurring_required: z.boolean(), is_recommended: z.boolean(),
});
const methodList = z.object({ items: z.array(methodRow).max(100) });
const quoteResult = z.object({
  base_price: amount, change_credit: amount, change_credit_days: z.number().int().nonnegative(),
  plan_discount_percent: z.number().int().min(0).max(100), discount_percent: z.number().int().min(0).max(100),
  final_price: amount, currency: z.string(),
});
const createdOrder = z.object({ order_id: z.number().int().positive().safe(), confirmation_url: z.string().max(4096).nullable() });
const ownOrders = z.object({ items: z.array(z.object({
  id: z.number().int().positive().safe(), status: z.string(), purchase_type: z.string(),
  plan_id: z.number().int(), duration_days: z.number().int(), target_subscription_id: z.number().int().nullable(),
})).max(50) });
const failure = z.object({ code: z.string().max(80) });
const stored = z.object({ fingerprint: z.string(), orderId: z.number(), paymentUrl: z.string().nullable() });

const orderSeconds = 25 * 60; // RemnaShop expires an unpaid order after 30 minutes
const reservationSeconds = 60;
const freeOrderHoldSeconds = 10 * 60;

const refusals: Record<string, CheckoutRefusal> = {
  PRICE_CHANGED: "price_changed",
  GATEWAY_EMAIL_REQUIRED: "email_required",
  PAYMENTS_DISABLED: "payments_disabled",
  SUBSCRIPTION_LIMIT_REACHED: "limit_reached",
  PLAN_NOT_FOUND: "plan_unavailable",
  PLAN_NOT_AVAILABLE: "plan_unavailable",
  GATEWAY_NOT_AVAILABLE: "method_unavailable",
  RECURRING_CONSENT_REQUIRED: "recurring_only",
};

function upstreamSelection(selection: CheckoutSelection) {
  return {
    plan_id: selection.plan_id, duration_days: selection.duration_days, currency: selection.currency,
    gateway_type: selection.gateway_type, payment_method: selection.payment_method,
    ...(selection.plan_code ? { plan_code: selection.plan_code } : {}),
  };
}

async function refusal(response: Response): Promise<CheckoutRefusal> {
  if (response.status === 401) { await cancelUpstreamResponseBody(response); return "session_ended"; }
  if (response.status === 429) { await cancelUpstreamResponseBody(response); return "rate_limited"; }
  let reason = "";
  try {
    reason = failure.parse(await readBoundedJsonFromUnknown(response, { maxBytes: 16384 })).code;
  } catch { /* An error page of a proxy carries no code. */ }
  if (refusals[reason]) return refusals[reason];
  // RemnaShop answers 502 with a code only after recording that no payment exists.
  if (response.status === 502 && reason) return "provider_unavailable";
  return response.status >= 400 && response.status < 500 ? "rejected" : "unavailable";
}

/** The page a customer may be sent to with their money: https, no embedded credentials. */
export function safePaymentUrl(value: string) {
  if (/[\u0000-\u0020\u007f\\]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch { return null; }
}

export async function listPaymentMethods(send: NativeSend) {
  const response = await send("/api/v1/checkout/methods?split_methods=true", { method: "GET", timeoutMs: 5000 });
  if (response.status !== 200) return { kind: await refusal(response) } as const;
  const parsed = methodList.safeParse(await readBoundedJsonFromUnknown(response, { maxBytes: 65536 }));
  if (!parsed.success) return { kind: "unavailable" } as const;
  // A method that insists on auto-renewal needs a consent this cabinet does not collect.
  return { kind: "listed", items: parsed.data.items.filter(row => !row.recurring_required) } as const;
}

export async function quoteCheckout(send: NativeSend, selection: CheckoutSelection) {
  const response = await send("/api/v1/checkout/quote", { method: "POST", timeoutMs: 5000, body: {
    ...upstreamSelection(selection),
    ...(selection.purchase_type === "RENEW" ? { renew_subscription_id: selection.subscription_id } : {}),
    ...(selection.purchase_type === "CHANGE" ? { change_subscription_id: selection.subscription_id } : {}),
  } });
  if (response.status !== 200) return { kind: await refusal(response) } as const;
  const parsed = quoteResult.safeParse(await readBoundedJsonFromUnknown(response, { maxBytes: 16384 }));
  if (!parsed.success || parsed.data.currency !== selection.currency) return { kind: "unavailable" } as const;
  return { kind: "quoted", quote: parsed.data } as const;
}

async function unpaidOrder(send: NativeSend, selection: CheckoutSelection) {
  const response = await send("/api/v1/transactions/me?page=1&page_size=50", { method: "GET", timeoutMs: 5000 });
  if (response.status !== 200) return { kind: await refusal(response) } as const;
  const orders = ownOrders.safeParse(await readBoundedJsonFromUnknown(response, { maxBytes: 131072 }));
  if (!orders.success) return { kind: "unavailable" } as const;
  const same = orders.data.items.filter(order => order.status === "PENDING"
    && order.purchase_type === selection.purchase_type && order.plan_id === selection.plan_id
    && order.duration_days === selection.duration_days
    && order.target_subscription_id === selection.subscription_id);
  return { kind: "found", orderId: same.length ? Math.max(...same.map(order => order.id)) : null } as const;
}

export async function createCheckout(
  userId: number, order: CheckoutOrder, send: NativeSend, store: CheckoutStore,
): Promise<CheckoutOutcome> {
  const { selection } = order;
  const fingerprint = createHash("sha256").update(JSON.stringify([
    selection.purchase_type, selection.plan_id, selection.duration_days, selection.currency,
    selection.gateway_type, selection.payment_method, selection.subscription_id, order.expected_price,
    ...(selection.plan_code ? [selection.plan_code] : []),
  ])).digest("hex");
  const resultKey = `clean-pay:v1:checkout:${userId}:${order.operation_id}`;
  const lockKey = `clean-pay:v1:checkout-lock:${userId}`;

  const finished = async (): Promise<CheckoutOutcome | null> => {
    const known = await store.read(resultKey);
    if (known === null) return null;
    const result = stored.parse(JSON.parse(known));
    return result.fingerprint === fingerprint
      ? { kind: "created", orderId: result.orderId, paymentUrl: result.paymentUrl } : { kind: "operation_reused" };
  };
  const before = await finished();
  if (before) return before;
  // One order at a time per customer: two tabs must not cancel each other's order.
  if (!await store.reserve(lockKey, order.operation_id, reservationSeconds)) return { kind: "in_progress" };

  const free = Number(order.expected_price) === 0;
  let keepLock = false;
  try {
    const raced = await finished();
    if (raced) return raced;
    const previous = await unpaidOrder(send, selection);
    if (previous.kind !== "found") return { kind: previous.kind };

    let response: Response;
    keepLock = free;
    try {
      response = await send("/api/v1/checkout", { method: "POST", timeoutMs: 30_000, body: {
        ...upstreamSelection(selection), purchase_type: selection.purchase_type,
        target_subscription_id: selection.subscription_id, customer_email: order.customer_email,
        expected_price: order.expected_price, replaces_order_id: previous.orderId, legal_locale: "ru",
      } });
    } catch {
      return { kind: free ? "check_subscriptions" : "unavailable" };
    }
    if (response.status !== 201) {
      // Our own fields are already checked, so a 422 is about the receipt address.
      const kind = response.status === 422 && order.customer_email ? "email_required" : await refusal(response);
      if (kind === "unavailable") return { kind: free ? "check_subscriptions" : kind };
      keepLock = false;
      return { kind };
    }
    let created;
    try {
      created = createdOrder.parse(await readBoundedJsonFromUnknown(response, { maxBytes: 16384 }));
    } catch {
      return { kind: free ? "check_subscriptions" : "unavailable" };
    }
    const paymentUrl = created.confirmation_url === null ? null : safePaymentUrl(created.confirmation_url);
    // A paid order without a usable page cannot be paid; the next attempt replaces it.
    if (!free && paymentUrl === null) return { kind: "provider_unavailable" };
    keepLock = false;
    await store.write(resultKey, JSON.stringify({ fingerprint, orderId: created.order_id, paymentUrl }), orderSeconds)
      .catch(() => { /* The customer still gets the page; a repeat replaces the order. */ });
    return { kind: "created", orderId: created.order_id, paymentUrl };
  } finally {
    // A free order with an unknown outcome may already be delivered: hold repeats back.
    if (keepLock) await store.write(lockKey, order.operation_id, freeOrderHoldSeconds).catch(() => undefined);
    else await store.remove(lockKey).catch(() => undefined);
  }
}
