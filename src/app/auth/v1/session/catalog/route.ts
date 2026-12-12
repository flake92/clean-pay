import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getEnv,
  cancelUpstreamResponseBody,
  credentialedFetch,
  readBoundedResponseText,
  loadNativeSession,
  nativeOrigin,
  nativeSessionEnabled,
  readNativeSessionHandle,
  validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";

const secureHeaders = { "cache-control": "no-store" };
const safeInt = z.number().int().safe();
const currency = z.enum(["USD", "XTR", "RUB"]);
const decimal = z.string().max(48).regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/);
const price = z.object({ currency, price: decimal, discounted_price: decimal.nullable() });
const duration = z.object({
  days: safeInt.nonnegative(),
  prices: z.array(price).min(1).max(3),
}).refine(row => new Set(row.prices.map(value => value.currency)).size === row.prices.length);
const plan = z.object({
  id: safeInt.positive(),
  name: z.string().min(1).max(256),
  type: z.enum(["TRAFFIC", "DEVICES", "BOTH", "UNLIMITED"]),
  is_trial: z.literal(false),
  durations: z.array(duration).min(1).max(50),
});
const catalog = z.object({
  items: z.array(plan).max(100),
  total: safeInt.nonnegative(),
  anchor_currency: currency,
}).refine(value => value.total === value.items.length
  && new Set(value.items.map(row => row.id)).size === value.items.length);
const reply = (status: number) => new NextResponse(null, { status, headers: secureHeaders });

// Base catalog only. Currency prices are estimates before gateway/actor quote;
// a visible plan is not a checkout authorization or renewal recommendation.
export async function POST(request: Request) {
  if (!nativeSessionEnabled() || process.env.CLEAN_PAY_V1_BASE_CATALOG !== "true") return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  if (new URL(request.url).search || request.body !== null) return reply(400);
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return reply(401);
    const upstream = await credentialedFetch(new URL("/api/v1/plans/catalog", origin), {
      method: "GET", headers: { authorization: "Bearer " + session.accessToken },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]), cache: "no-store",
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return reply(upstream.status === 401 || upstream.status === 403 ? 401 : 502);
    }
    let decoded;
    try {
      decoded = catalog.safeParse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 65536 })));
    } catch { return reply(502); }
    if (!decoded.success) return reply(502);
    const after = await loadNativeSession(origin, handle);
    if (!after || after.accessToken !== session.accessToken || after.userId !== session.userId
      || after.canonicalEmail !== session.canonicalEmail) return reply(401);
    return NextResponse.json(decoded.data, { headers: secureHeaders });
  } catch {
    return reply(503);
  }
}
