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
const input = z.object({
  plan_id: z.number().int().min(1).max(2147483647),
  duration_days: z.number().int().min(0).max(2147483647),
  currency,
}).strict();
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

// Estimate for a visible base-catalog choice, before selecting a payment method.
// Neither the upstream quote nor this adapter authorizes an order or renewal.
export async function POST(request: Request) {
  if (!nativeSessionEnabled() || process.env.CLEAN_PAY_V1_BASE_QUOTE !== "true") return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  if (new URL(request.url).search) return reply(400);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415);
  let selection;
  try {
    selection = input.parse(JSON.parse(await readBoundedResponseText(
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
    await assertRateLimit({ action: "v1_base_quote", sessionId: String(session.userId), limit: 20, windowSeconds: 60 });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    const authorization = "Bearer " + session.accessToken;
    const listed = await credentialedFetch(new URL("/api/v1/plans/catalog", origin), {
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
