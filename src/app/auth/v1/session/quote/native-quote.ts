import { NextResponse } from "next/server";
import { z } from "zod";
import {
  assertRateLimit,
  cancelUpstreamResponseBody,
  credentialedFetch,
  getEnv,
  loadNativeSession,
  nativeOrigin,
  nativeSessionEnabled,
  readBoundedResponseText,
  readNativeSessionHandle,
  ServiceError,
  validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";
import { baseCatalog, currency, decimal } from "../catalog/schema";

const headers = { "cache-control": "no-store" };
const identifier = z.number().int().min(1).max(2147483647);
const baseInput = z.object({
  plan_id: identifier,
  duration_days: z.number().int().min(0).max(2147483647),
  currency,
}).strict();
const renewalInput = baseInput.extend({ renew_subscription_id: identifier });
const ownedSubscriptions = z.object({
  items: z.array(z.object({ id: identifier })).max(100),
  total: z.number().int().nonnegative().safe(),
}).refine(value => value.total === value.items.length
  && new Set(value.items.map(row => row.id)).size === value.items.length);
const percent = z.number().int().min(0).max(100);
const quote = z.object({
  base_price: decimal,
  final_price: decimal,
  plan_discount_percent: percent,
  discount_percent: percent,
  currency,
});
const reply = (status: number) => new NextResponse(null, { status, headers });

async function upstreamError(response: Response, allowUnavailable = false) {
  await cancelUpstreamResponseBody(response);
  if (response.status === 401 || response.status === 403) return reply(401);
  if (allowUnavailable && (response.status === 400 || response.status === 404)) return reply(404);
  return reply(502);
}

// The same boundaries apply to base and explicitly selected owned-renewal estimates.
// Neither handler authorizes an order or changes a subscription.
export async function nativeQuote(request: Request, mode: "base" | "renewal") {
  const renewing = mode === "renewal";
  const enabled = renewing ? process.env.CLEAN_PAY_V1_RENEWAL_QUOTE : process.env.CLEAN_PAY_V1_BASE_QUOTE;
  if (!nativeSessionEnabled() || enabled !== "true") return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  if (new URL(request.url).search) return reply(400);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415);
  let selection;
  try {
    selection = (renewing ? renewalInput : baseInput).parse(JSON.parse(await readBoundedResponseText(
      new Response(request.body, { headers: request.headers }), { maxBytes: 1024 },
    )));
  } catch { return reply(400); }
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return reply(401);
    const stillCurrent = async () => {
      const current = await loadNativeSession(origin, handle);
      return current?.accessToken === session.accessToken && current.userId === session.userId
        && current.canonicalEmail === session.canonicalEmail;
    };
    await assertRateLimit({ action: renewing ? "v1_renewal_quote" : "v1_base_quote", sessionId: String(session.userId), limit: 20, windowSeconds: 60 });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    const authorization = "Bearer " + session.accessToken;
    const catalogUrl = new URL("/api/v1/plans/catalog", origin);
    if ("renew_subscription_id" in selection) {
      const owned = await credentialedFetch(new URL("/api/v1/subscriptions/me", origin), {
        method: "GET", headers: { authorization }, signal, cache: "no-store",
      });
      if (owned.status !== 200) return upstreamError(owned);
      let subscriptions;
      try {
        subscriptions = ownedSubscriptions.parse(JSON.parse(await readBoundedResponseText(owned, { maxBytes: 65536 })));
      } catch { return reply(502); }
      if (!await stillCurrent()) return reply(401);
      if (!subscriptions.items.some(row => row.id === selection.renew_subscription_id)) return reply(404);
      catalogUrl.searchParams.set("renew_subscription_id", String(selection.renew_subscription_id));
    }
    const listed = await credentialedFetch(catalogUrl, {
      method: "GET", headers: { authorization }, signal, cache: "no-store",
    });
    if (listed.status !== 200) return upstreamError(listed);
    let catalog;
    try {
      catalog = baseCatalog.parse(JSON.parse(await readBoundedResponseText(listed, { maxBytes: 65536 })));
    } catch { return reply(502); }
    if (!await stillCurrent()) return reply(401);
    const offered = catalog.items.find(plan => plan.id === selection.plan_id)?.durations.some(duration =>
      duration.days === selection.duration_days && duration.prices.some(price => price.currency === selection.currency));
    if (!offered) return reply(404);

    const estimated = await credentialedFetch(new URL("/api/v1/checkout/quote", origin), {
      method: "POST", headers: { authorization, "content-type": "application/json" }, signal, cache: "no-store",
      body: JSON.stringify(selection),
    });
    if (estimated.status !== 200) return upstreamError(estimated, true);
    let decoded;
    try {
      decoded = quote.parse(JSON.parse(await readBoundedResponseText(estimated, { maxBytes: 8192 })));
    } catch { return reply(502); }
    if (decoded.currency !== selection.currency) return reply(502);
    if (!await stillCurrent()) return reply(401);
    return NextResponse.json(decoded, { headers });
  } catch (error) {
    return reply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
