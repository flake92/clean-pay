import { NextResponse } from "next/server";
import { z } from "zod";
import {
  cancelUpstreamResponseBody, credentialedFetch, getEnv, loadNativeSession,
  nativeOrigin, nativeCabinetReadSessionEnabled, readBoundedResponseText, readNativeSessionHandle,
  validateRequestSource,
  nativeFeatureEnabled,
} from "@/app/_composition/remnashop-v1-runtime";

const privateHeaders = { "cache-control": "no-store" };
const empty = (status: number) => new NextResponse(null, { status, headers: privateHeaders });
const id = z.number().int().positive().safe();
const body = z.object({ transaction_id: id }).strict();
const ownStatus = z.object({
  id,
  status: z.enum(["PENDING", "PAID", "FAILED", "CANCELED", "REFUNDED"]),
  final_price: z.string().max(48).regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u),
  currency: z.enum(["USD", "RUB", "XTR"]),
  purchase_type: z.enum(["NEW", "RENEW", "CHANGE"]),
  created_at: z.string().max(40).datetime({offset:true}).nullable(),
});

export async function POST(request: Request) {
  // Read only. Never invoke the upstream check-payment action (which can settle an order).
  if (!nativeCabinetReadSessionEnabled() || !nativeFeatureEnabled(process.env, "PAYMENT_HISTORY")) return empty(404);
  if (!validateRequestSource({headers: request.headers, trustedAppUrl: getEnv().publicAppUrl}).ok) return empty(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return empty(401);
  if (new URL(request.url).search) return empty(400);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return empty(415);
  let transactionId: number;
  try {
    transactionId = body.parse(JSON.parse(await readBoundedResponseText(
      new Response(request.body, {headers: request.headers}), {maxBytes: 1024},
    ))).transaction_id;
  } catch {
    return empty(400);
  }
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return empty(401);
    const upstream = await credentialedFetch(new URL(`/api/v1/transactions/me/${transactionId}`, origin), {
      method: "GET", headers: {authorization: "Bearer " + session.accessToken},
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]), cache: "no-store",
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      if (upstream.status === 401) return empty(401);
      if (upstream.status === 403 || upstream.status === 404) return empty(404);
      if (upstream.status === 429) return empty(429);
      return empty(502);
    }
    let decoded;
    try {
      decoded = ownStatus.safeParse(JSON.parse(await readBoundedResponseText(upstream, {maxBytes: 32768})));
    } catch { return empty(502); }
    if (!decoded.success || decoded.data.id !== transactionId) return empty(502);
    const after = await loadNativeSession(origin,handle);
    if (!after || after.userId !== session.userId
      || after.canonicalEmail !== session.canonicalEmail) return empty(401);
    return NextResponse.json(decoded.data,{headers: privateHeaders});
  } catch {
    return empty(503);
  }
}
