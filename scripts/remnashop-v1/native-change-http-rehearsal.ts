import { z } from "zod";
import { readBoundedJsonFromUnknown } from "../../src/backend/integrations/http/upstream-http";
import { isNativeOrderProfile, nativeTwoDecimalMinor, type NativeOrderProfile } from "./native-checkout-rehearsal";
import { dispatchNativeChange, type NativeChangeIntent, type NativeChangeJournal } from "./native-change-rehearsal";

// Test composition only. No framework route imports this module.
type Session = { userId: number; accessToken: string };
type Dependencies = {
  // Server-selected test profile. The request cannot change provider or currency.
  profile?: NativeOrderProfile;
  authorize(request: Request): Promise<Session | null>;
  isCurrent(request: Request, session: Session): Promise<boolean>;
  validateSource(request: Request): boolean;
  send(path: string, accessToken: string, init: { method: "GET" | "POST"; signal: AbortSignal; body?: string }): Promise<Response>;
  journal: NativeChangeJournal;
  // Read only; scope to the authenticated owner, key and original terms.
  findOperation(intent: NativeChangeIntent): Promise<
    { kind: "missing" | "conflict" | "do_not_resend" } | { kind: "confirmed"; orderId: number }
  >;
};
const positiveId = z.number().int().min(1).max(2147483647);
const inputSchema = z.object({
  operation_id: z.uuid(),
  subscription_id: positiveId,
  plan_id: positiveId,
  duration_days: positiveId,
  approved_price_minor: z.number().int().positive().safe(),
}).strict();
const catalogSchema = z.object({ items: z.array(z.object({
  id: positiveId,
  durations: z.array(z.object({ days: z.number().int().nonnegative(), prices: z.array(z.object({ currency: z.string() })) })),
})) });
const methodsSchema = z.object({ items: z.array(z.object({
  gateway_type: z.string(), currency: z.string(), recurring_required: z.boolean(),
})) });
const quoteSchema = z.object({
  currency: z.enum(["USD", "RUB"]),
  final_price: z.string().regex(/^\d{1,14}(?:\.\d{1,12})?$/u),
});
const response = (status: number, body: object) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function nativeChangeHttpRehearsal(request: Request, deps: Dependencies) {
  if (process.env.NODE_ENV !== "test") return response(404, { outcome: "disabled" });
  if (request.method !== "POST") return response(405, { outcome: "method_not_allowed" });
  if (!deps.validateSource(request)) return response(403, { outcome: "wrong_source" });
  if (new URL(request.url).search) return response(400, { outcome: "invalid_input" });
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return response(415, { outcome: "invalid_content_type" });
  }
  let input;
  try {
    input = inputSchema.parse(await readBoundedJsonFromUnknown(new Response(request.body, { headers: request.headers }), { maxBytes: 1024 }));
  } catch {
    return response(400, { outcome: "invalid_input" });
  }

  const configured = deps.profile ?? { currency: "USD", gateway: "HELEKET" };
  const profile = { currency: configured.currency, gateway: configured.gateway };
  if (!isNativeOrderProfile(profile)) return response(503, { outcome: "unavailable" });
  try {
    const session = await deps.authorize(request);
    if (!session) return response(401, { outcome: "not_authenticated" });
    const stillCurrent = () => deps.isCurrent(request, session);
    const intent: NativeChangeIntent = {
      accountId: session.userId, subscriptionId: input.subscription_id, planId: input.plan_id, durationDays: input.duration_days,
      operationId: input.operation_id, amountMinor: input.approved_price_minor, ...profile,
    };
    if (!await stillCurrent()) return response(401, { outcome: "not_authenticated" });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
    const call = async (path: string, status: number, body?: object) => {
      const result = await deps.send(path, session.accessToken, {
        method: body ? "POST" : "GET",
        signal,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (result.status !== status) {
        try { await result.body?.cancel(); } catch { /* do not reuse the body */ }
        throw new Error("Unexpected native status");
      }
      return readBoundedJsonFromUnknown(result, { maxBytes: 65536 });
    };
    const ownership = z.object({
      items: z.array(z.object({id:positiveId,status:z.string(),plan_id:positiveId,is_trial:z.boolean()})).max(100),
      total: z.number().int().min(0).max(100),
    }).parse(await call("/api/v1/subscriptions/me", 200));
    if (ownership.total !== ownership.items.length || new Set(ownership.items.map(row => row.id)).size !== ownership.items.length) {
      return response(502, { outcome: "ownership_unverified" });
    }
    const target = ownership.items.find(row => row.id === input.subscription_id);
    if (!target) return response(404, { outcome: "target_unavailable" });
    // Replay uses the original owned terms, never a new, potentially changed quote.
    let prior;
    try {
      prior = await deps.findOperation(intent);
    } catch {
      return response(503, { outcome: "unavailable" });
    }
    if (!await stillCurrent()) return response(401, { outcome: "not_authenticated" });
    if (prior.kind === "confirmed") {
      if (!Number.isSafeInteger(prior.orderId) || prior.orderId < 1) return response(409, { outcome: "do_not_resend" });
      return response(200, { outcome: "order_confirmed", order_id: prior.orderId });
    }
    if (prior.kind !== "missing") return response(409, { outcome: prior.kind });
    if (target.status !== "ACTIVE" || target.is_trial) return response(404, { outcome: "target_unavailable" });
    if (target.plan_id === intent.planId) return response(404, { outcome: "selection_unavailable" });
    const catalog = catalogSchema.parse(await call("/api/v1/plans/catalog", 200));
    const offered = catalog.items.find(plan => plan.id === input.plan_id)?.durations.some(duration =>
      duration.days === input.duration_days && duration.prices.some(price => price.currency === profile.currency));
    if (!offered) return response(404, { outcome: "selection_unavailable" });
    const methods = methodsSchema.parse(await call("/api/v1/checkout/methods", 200));
    if (!methods.items.some(method => method.gateway_type === profile.gateway && method.currency === profile.currency && !method.recurring_required)) {
      return response(404, { outcome: "method_unavailable" });
    }
    const selection = { plan_id: input.plan_id, duration_days: input.duration_days, currency: profile.currency, gateway_type: profile.gateway };
    const quote = quoteSchema.parse(await call("/api/v1/checkout/quote", 200, {...selection, change_subscription_id: input.subscription_id}));
    const price = nativeTwoDecimalMinor(quote.final_price);
    if (quote.currency !== profile.currency || price === null || price <= 0) return response(502, { outcome: "invalid_quote" });
    if (price !== input.approved_price_minor) return response(409, { outcome: "price_changed" });
    if (!await stillCurrent()) return response(401, { outcome: "not_authenticated" });

    const outcome = await dispatchNativeChange(intent, deps.journal, {
      async createOnce() {
        if (signal.aborted || !await stillCurrent()) throw new Error("Native session changed before dispatch");
        return call("/api/v1/checkout", 201, { ...selection, purchase_type: "CHANGE", target_subscription_id: input.subscription_id, expected_price: quote.final_price });
      },
      async readOwnOrder(accountId, orderId) {
        if (accountId !== session.userId || !await stillCurrent()) throw new Error("Native session changed before read");
        return call("/api/v1/transactions/me/" + orderId, 200);
      },
    });

    if (outcome.kind === "order_confirmed") {
      if (!await stillCurrent()) return response(401, { outcome: "not_authenticated" });
      return response(outcome.replayed ? 200 : 201, { outcome: outcome.kind, order_id: outcome.orderId });
    }
    if (outcome.kind === "unavailable") return response(503, { outcome: outcome.kind });
    if (outcome.kind === "invalid_intent") return response(400, { outcome: outcome.kind });
    return response(409, { outcome: outcome.kind });
  } catch {
    return response(502, { outcome: "native_rehearsal_unavailable" });
  }
}
