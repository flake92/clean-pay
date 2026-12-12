import { z } from "zod";
import { canonicalV1Email } from "@/app/auth/v1/email/canonical-email";
import {
  cancelUpstreamResponseBody, credentialedFetch, getEnv, loadNativeSession,
  nativeOrigin, nativeSessionEnabled, readBoundedResponseText, readNativeSessionHandle,
  validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";
import { readNativeGiftMetadata } from "@/backend/integrations/remnashop/native-gift-metadata-reader";

const id = z.number().int().min(1).max(2147483647);
const nativeActor = z.object({ id, email: z.string().email().max(255) });
const row = z.object({
  ownerId: id,
  publicRef: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/u),
  status: z.enum(["AVAILABLE", "HISTORICAL_HOLD", "EXPIRED", "UNAVAILABLE"]),
  durationDays: id,
  planName: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]*$/u),
  expiresAt: z.date().nullable(),
}).strict();
const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const reply = (status: number) => new Response(null, { status, headers });

/** Staging read-only only. Does not grant, reveal, redeem or create a gift. */
export async function POST(request: Request) {
  if (!nativeSessionEnabled() || process.env.CLEAN_PAY_V1_GIFT_METADATA !== "true") return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  if (new URL(request.url).search || request.body !== null) return reply(400);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return reply(401);
    const upstream = await credentialedFetch(new URL("/api/v1/users/me", origin), {
      method: "GET", headers: { authorization: "Bearer " + session.accessToken },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]), cache: "no-store",
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return reply(upstream.status === 401 || upstream.status === 403 ? 401 : 502);
    }
    let identity;
    try {
      identity = nativeActor.safeParse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 32768 })));
    } catch { return reply(502); }
    if (!identity.success) return reply(502);
    if (identity.data.id !== session.userId || canonicalV1Email(identity.data.email) !== session.canonicalEmail) return reply(401);
    const stillCurrent = async () => {
      const current = await loadNativeSession(origin, handle);
      return current?.userId === session.userId && current.canonicalEmail === session.canonicalEmail
        && current.accessToken === session.accessToken;
    };
    if (!await stillCurrent()) return reply(401);
    const decoded = z.array(row).max(50).safeParse(await readNativeGiftMetadata({ origin: origin.origin, ownerId: session.userId }));
    if (!await stillCurrent()) return reply(401);
    if (!decoded.success || decoded.data.some(e => e.ownerId !== session.userId)
      || new Set(decoded.data.map(e => e.publicRef)).size !== decoded.data.length) return reply(503);
    const items = decoded.data.map(({ publicRef, status, durationDays, planName, expiresAt }) =>
      ({ publicRef, status, durationDays, planName, expiresAt: expiresAt?.toISOString() ?? null }));
    return Response.json({ items }, { headers });
  } catch {
    return reply(503);
  }
}
