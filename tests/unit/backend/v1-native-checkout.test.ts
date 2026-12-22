import { beforeEach, expect, it, vi } from "vitest";
import {
  checkoutOrder, checkoutSelection, createCheckout, listPaymentMethods, quoteCheckout, safePaymentUrl, type NativeSend,
} from "@/backend/integrations/remnashop/native-checkout";

const state = new Map<string, string>();
const store = {
  reserve: async (key: string, value: string) => !state.has(key) && Boolean(state.set(key, value)),
  read: async (key: string) => state.get(key) ?? null,
  write: async (key: string, value: string) => { state.set(key, value); },
  remove: async (key: string) => { state.delete(key); },
};
const send = vi.fn<NativeSend>();
const selection = { purchase_type: "NEW" as const, plan_id: 5, duration_days: 30, currency: "RUB" as const,
  gateway_type: "YOOKASSA", payment_method: "SBP", subscription_id: null };
const order = { operation_id: "7b0c1c1e-5d4f-4a55-9a51-111111111111", selection, expected_price: "300.00", customer_email: null };
const pending = { id: 41, status: "PENDING", purchase_type: "NEW", plan_id: 5, duration_days: 30, target_subscription_id: null };
const list = (...items: object[]) => Response.json({ items, total: items.length, page: 1, page_size: 50 });
const created = (url: string | null = "https://pay.example/42", id = 42) =>
  Response.json({ order_id: id, confirmation_url: url }, { status: 201 });
const refused = (status: number, code: string) => Response.json({ detail: "x", code }, { status });
const lock = "clean-pay:v1:checkout-lock:9";
const bodyOf = (call: number) => send.mock.calls[call][1].body as Record<string, unknown>;

beforeEach(() => { state.clear(); send.mockReset(); });

it("returns the payment page and replays it for the same operation without a second order", async () => {
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(created());
  const first = await createCheckout(9, order, send, store);
  expect(first).toEqual({ kind: "created", orderId: 42, paymentUrl: "https://pay.example/42" });
  expect(bodyOf(1)).toMatchObject({ purchase_type: "NEW", expected_price: "300.00", payment_method: "SBP",
    target_subscription_id: null, replaces_order_id: null });
  expect(await createCheckout(9, order, send, store)).toEqual(first);
  expect(send).toHaveBeenCalledTimes(2);
  expect(state.has(lock)).toBe(false);
});

it("never replays an operation with other terms or for another customer", async () => {
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(created());
  await createCheckout(9, order, send, store);
  expect(await createCheckout(9, { ...order, expected_price: "1.00" }, send, store)).toEqual({ kind: "operation_reused" });
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(created("https://pay.example/43", 43));
  expect(await createCheckout(10, order, send, store)).toMatchObject({ orderId: 43 });
});

it("replaces the order a lost answer left behind", async () => {
  send.mockResolvedValueOnce(list()).mockRejectedValueOnce(new Error("timeout"));
  expect(await createCheckout(9, order, send, store)).toEqual({ kind: "unavailable" });
  send.mockResolvedValueOnce(list({ ...pending, id: 40, plan_id: 6 }, pending)).mockResolvedValueOnce(created());
  expect(await createCheckout(9, order, send, store)).toMatchObject({ kind: "created" });
  expect(bodyOf(3).replaces_order_id).toBe(41);
});

it("only replaces an unpaid order of the same purchase", async () => {
  const renew = { ...order, selection: { ...selection, purchase_type: "RENEW" as const, subscription_id: 3 } };
  send.mockResolvedValueOnce(list(pending, { ...pending, id: 42, status: "PAID" },
    { ...pending, id: 43, purchase_type: "RENEW", target_subscription_id: 4 })).mockResolvedValueOnce(created());
  await createCheckout(9, renew, send, store);
  expect(bodyOf(1)).toMatchObject({ replaces_order_id: null, target_subscription_id: 3, purchase_type: "RENEW" });
});

it.each([
  [409, "PRICE_CHANGED", "price_changed"], [400, "GATEWAY_EMAIL_REQUIRED", "email_required"],
  [403, "PAYMENTS_DISABLED", "payments_disabled"], [404, "PLAN_NOT_FOUND", "plan_unavailable"],
  [400, "SOMETHING_NEW", "rejected"], [502, "PAYMENT_GATEWAY_ERROR", "provider_unavailable"], [401, "TOKEN_INVALID", "session_ended"],
])("a definite refusal %i %s leaves the customer free to try again", async (status, code, kind) => {
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(refused(status, code));
  expect(await createCheckout(9, order, send, store)).toEqual({ kind });
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(created());
  expect(await createCheckout(9, order, send, store)).toMatchObject({ kind: "created" });
});

it("runs one checkout at a time per customer", async () => {
  state.set(lock, "other");
  expect(await createCheckout(9, order, send, store)).toEqual({ kind: "in_progress" });
  expect(send).not.toHaveBeenCalled();
  expect(state.get(lock)).toBe("other");
});

it("does not repeat a free order whose outcome is unknown", async () => {
  const free = { ...order, expected_price: "0.00" };
  send.mockResolvedValueOnce(list()).mockRejectedValueOnce(new Error("timeout"));
  expect(await createCheckout(9, free, send, store)).toEqual({ kind: "check_subscriptions" });
  expect(await createCheckout(9, { ...free, operation_id: "7b0c1c1e-5d4f-4a55-9a51-222222222222" }, send, store))
    .toEqual({ kind: "in_progress" });
  expect(send).toHaveBeenCalledTimes(2);
});

it("accepts a free order without a payment page but not a paid one", async () => {
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(created(null));
  expect(await createCheckout(9, { ...order, expected_price: "0" }, send, store)).toMatchObject({ kind: "created", paymentUrl: null });
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(created("http://pay.example/1"));
  expect(await createCheckout(11, order, send, store)).toEqual({ kind: "provider_unavailable" });
  for (const url of ["javascript:alert(1)", "https://u:p@pay.example/", "https://pay.example/\n", "/relative"]) {
    expect(safePaymentUrl(url)).toBeNull();
  }
});

it("prices the exact way to pay and hides methods that force auto-renewal", async () => {
  const row = { gateway_type: "YOOKASSA", currency: "RUB", method: "SBP", name: "СБП", requires_email: false,
    recurring_required: false, is_recommended: true };
  send.mockResolvedValueOnce(Response.json({ items: [row, { ...row, method: "BANK_CARD", recurring_required: true }], total: 2 }));
  expect(await listPaymentMethods(send)).toEqual({ kind: "listed", items: [row] });
  const quote = { base_price: "400", change_credit: "0", change_credit_days: 0, plan_discount_percent: 25,
    discount_percent: 0, final_price: "300", currency: "RUB" };
  send.mockResolvedValueOnce(Response.json(quote));
  expect(await quoteCheckout(send, { ...selection, purchase_type: "CHANGE", subscription_id: 3 })).toEqual({ kind: "quoted", quote });
  expect(bodyOf(1)).toMatchObject({ gateway_type: "YOOKASSA", payment_method: "SBP", change_subscription_id: 3 });
});

it("requires a target exactly for renewals and changes", () => {
  expect(checkoutSelection.safeParse(selection).success).toBe(true);
  expect(checkoutSelection.safeParse({ ...selection, subscription_id: 3 }).success).toBe(false);
  expect(checkoutSelection.safeParse({ ...selection, purchase_type: "RENEW" }).success).toBe(false);
  expect(checkoutOrder.safeParse({ ...order, expected_price: "-1" }).success).toBe(false);
});

it("reports a refused receipt address as such", async () => {
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(refused(422, "VALIDATION_ERROR"));
  expect(await createCheckout(9, { ...order, customer_email: "a@example.test" }, send, store)).toEqual({ kind: "email_required" });
});

it("still sends the customer to pay when the result cannot be remembered", async () => {
  const broken = { ...store, write: async () => { throw new Error("redis"); }, remove: async () => { throw new Error("redis"); } };
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(created());
  expect(await createCheckout(9, order, send, broken)).toMatchObject({ kind: "created", orderId: 42 });
  state.clear();
  send.mockResolvedValueOnce(list()).mockRejectedValueOnce(new Error("timeout"));
  expect(await createCheckout(9, { ...order, expected_price: "0" }, send, broken)).toEqual({ kind: "check_subscriptions" });
});

it("treats unreadable answers as unknown and never as a price or an order", async () => {
  const html = () => new Response("<html>", { status: 200, headers: { "content-type": "application/json" } });
  send.mockResolvedValueOnce(Response.json({ items: "x" }));
  expect(await listPaymentMethods(send)).toEqual({ kind: "unavailable" });
  send.mockResolvedValueOnce(refused(429, "X"));
  expect(await listPaymentMethods(send)).toEqual({ kind: "rate_limited" });
  send.mockResolvedValueOnce(Response.json({ final_price: "1" }));
  expect(await quoteCheckout(send, selection)).toEqual({ kind: "unavailable" });
  send.mockResolvedValueOnce(Response.json({ items: [{ id: "x" }] }));
  expect(await createCheckout(9, order, send, store)).toEqual({ kind: "unavailable" });
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect(await createCheckout(9, order, send, store)).toEqual({ kind: "unavailable" });
  send.mockResolvedValueOnce(list()).mockResolvedValueOnce(new Response(html().body, { status: 201 }));
  expect(await createCheckout(9, order, send, store)).toEqual({ kind: "unavailable" });
});

it("sends the code of a plan sold by link and refuses it for a renewal", async () => {
  const { checkoutSelection, quoteCheckout } = await import("@/backend/integrations/remnashop/native-checkout");
  const selection = { purchase_type: "NEW", plan_id: 5, duration_days: 30, currency: "RUB", gateway_type: "YOOKASSA",
    payment_method: null, subscription_id: null, plan_code: "x-1" } as const;
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 429 }));
  await quoteCheckout(send, checkoutSelection.parse(selection));
  expect(send.mock.calls[0][1].body).toMatchObject({ plan_id: 5, plan_code: "x-1" });
  expect(checkoutSelection.safeParse({ ...selection, purchase_type: "RENEW", subscription_id: 1 }).success).toBe(false);
});
