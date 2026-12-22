import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getEnv,
  cancelUpstreamResponseBody,
  credentialedFetch,
  readBoundedResponseText,
  loadNativeSession,
  nativeOrigin,
  nativeCabinetReadSessionEnabled,
  readNativeSessionHandle,
  validateRequestSource,
  nativeFeatureEnabled,
} from "@/app/_composition/remnashop-v1-runtime";

const secureHeaders = { "cache-control": "no-store" };
const positiveInt = z.number().int().positive().safe();
const decimal = z.string().max(48).regex(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/);
const entry = z.object({
  id: positiveInt,
  status: z.enum(["PENDING", "PAID", "FAILED", "CANCELED", "REFUNDED"]),
  final_price: decimal,
  currency: z.enum(["USD", "XTR", "RUB"]),
  purchase_type: z.enum(["NEW", "RENEW", "CHANGE"]),
  created_at: z.string().max(40).datetime({ offset: true }).nullable(),
});
const history = z.object({
  items: z.array(entry).max(50),
  total: z.number().int().nonnegative().safe(),
  page: positiveInt,
  page_size: positiveInt,
});

const reply = (status: number) => new NextResponse(null, { status, headers: secureHeaders });

function pagination(url: string) {
  const params = new URL(url).searchParams;
  if ([...params.keys()].some(key => key !== "page" && key !== "page_size")) return null;
  const parse = (key: string, fallback: number, max: number) => {
    const values = params.getAll(key);
    if (!values.length) return fallback;
    if (values.length !== 1 || !/^[1-9]\d{0,3}$/.test(values[0])) return null;
    const value = Number(values[0]);
    return value <= max ? value : null;
  };
  const page = parse("page", 1, 1000), size = parse("page_size", 20, 50);
  return page !== null && size !== null ? { page, size } : null;
}

// An account's native read-only ledger view. Native IDs are not legacy order IDs;
// no retry, refund, entitlement decision or upstream cookie leaves this route.
export async function POST(request: Request) {
  if (!nativeCabinetReadSessionEnabled() || !nativeFeatureEnabled(process.env, "PAYMENT_HISTORY")) return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  const pager = pagination(request.url);
  if (!pager) return reply(400);
  // App Router may expose a non-null stream for a bodyless request. Accept
  // only zero bytes; reject any payload before resolving the native session.
  if (request.body !== null) {
    try {
      await readBoundedResponseText(new Response(request.body, { headers: request.headers }), { maxBytes: 0 });
    } catch { return reply(400); }
  }
  const { page, size } = pager;
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return reply(401);
    const url = new URL("/api/v1/transactions/me", origin);
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", String(size));
    const upstream = await credentialedFetch(url, {
      method: "GET", headers: { authorization: "Bearer " + session.accessToken },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]), cache: "no-store",
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return reply(upstream.status === 401 || upstream.status === 403 ? 401 : 502);
    }
    let decoded;
    try {
      decoded = history.safeParse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 65536 })));
    } catch { return reply(502); }
    if (!decoded.success) return reply(502);
    const result = decoded.data;
    const maxCount = Math.max(0, Math.min(size, result.total - (page - 1) * size));
    if (result.page !== page || result.page_size !== size || result.items.length > maxCount
      || new Set(result.items.map(item => item.id)).size !== result.items.length) return reply(502);
    const after = await loadNativeSession(origin, handle);
    if (!after || after.userId !== session.userId
      || after.canonicalEmail !== session.canonicalEmail) return reply(401);
    return NextResponse.json(result, { headers: secureHeaders });
  } catch {
    return reply(503);
  }
}
