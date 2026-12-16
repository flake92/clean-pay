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
} from "@/app/_composition/remnashop-v1-runtime";

const secureHeaders = { "cache-control": "no-store" };
const item = z.object({
  id: z.number().int().positive().safe(),
  status: z.enum(["ACTIVE", "LIMITED", "EXPIRED", "DISABLED", "DELETED"]),
  expire_at: z.string().max(40).datetime({ offset: true }),
  is_trial: z.boolean(),
  is_unlimited: z.boolean(),
});
const subscriptionList = z.object({
  items: z.array(item).max(100),
  total: z.number().int().nonnegative().safe(),
}).refine(value => value.total === value.items.length
  && new Set(value.items.map(s => s.id)).size === value.items.length);

const effectiveLimit = z.number().int().min(0).max(2147483647);
const entitlementList = subscriptionList.safeExtend({
  items: z.array(item.extend({
    grace_until: z.string().max(40).datetime({ offset: true }).nullable(),
    effective_traffic_limit: effectiveLimit,
    effective_device_limit: effectiveLimit,
  })).max(100),
});

const reply = (status: number) => new NextResponse(null, { status, headers: secureHeaders });

// New path only: deliberately no legacy "current" selection, device write,
// connect URL, signature, plan entitlement decision, or implicit refresh.
export async function POST(request: Request) {
  if (!nativeCabinetReadSessionEnabled() || process.env.CLEAN_PAY_V1_SUBSCRIPTION_LIST !== "true") return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return reply(401);
    const upstream = await credentialedFetch(new URL("/api/v1/subscriptions/me", origin), {
      method: "GET", headers: { authorization: "Bearer " + session.accessToken },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]), cache: "no-store",
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return reply(upstream.status === 401 || upstream.status === 403 ? 401 : 502);
    }
    let decoded;
    try {
      const schema = process.env.CLEAN_PAY_V1_SUBSCRIPTION_GRACE_LIMITS === "true" ? entitlementList : subscriptionList;
      decoded = schema.safeParse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 65536 })));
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
