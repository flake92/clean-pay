import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getEnv,
  cancelUpstreamResponseBody,
  credentialedFetch,
  readBoundedJsonFromUnknown,
  readBoundedResponseText,
  loadNativeSession,
  nativeOrigin,
  nativeCabinetReadSessionEnabled,
  readNativeSessionHandle,
  validateRequestSource,
  nativeFeatureEnabled,
} from "@/app/_composition/remnashop-v1-runtime";

const secureHeaders = { "cache-control": "no-store" };
const safeLabel = z.string().max(128).nullable().optional().transform(value => value ?? null);
const date = z.string().max(40).datetime({ offset: true });
const device = z.object({
  hwid: z.string().min(1).max(256),
  name: safeLabel,
  platform: safeLabel,
  os_version: safeLabel,
  device_model: safeLabel,
  app: safeLabel,
  created_at: date,
  last_fetched_at: date,
});
const deviceList = z.object({
  items: z.array(device).max(100),
  total: z.number().int().min(0).max(100),
}).refine(value => value.total === value.items.length
  && new Set(value.items.map(item => item.hwid)).size === value.items.length);

const reply = (status: number) => new NextResponse(null, { status, headers: secureHeaders });

function subscriptionId(request: Request) {
  const values = [...new URL(request.url).searchParams.entries()];
  if (values.length !== 1) return null;
  const [key, id] = values[0];
  return key === "subscription_id" && /^[1-9]\d{0,9}$/u.test(id) && Number(id) <= 2147483647 ? id : null;
}

// Upholds the upstream /me ownership check, using only the stored user bearer.
export async function POST(request: Request) {
  if (!nativeCabinetReadSessionEnabled() || !nativeFeatureEnabled(process.env, "SUBSCRIPTION_DEVICES")) return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  const id = subscriptionId(request);
  if (!id) return reply(400);
  // Next's browser-facing POST can wrap a bodyless request in an empty
  // stream. Accept zero bytes only; a real payload is still rejected.
  if (request.body !== null) {
    try {
      await readBoundedResponseText(new Response(request.body, { headers: request.headers }), { maxBytes: 0 });
    } catch { return reply(400); }
  }
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return reply(401);
    const upstream = await credentialedFetch(new URL("/api/v1/subscriptions/me/" + id + "/devices", origin), {
      method: "GET", headers: { authorization: "Bearer " + session.accessToken },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]), cache: "no-store",
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      if (upstream.status === 401) return reply(401);
      if (upstream.status === 400 || upstream.status === 403 || upstream.status === 404) return reply(404);
      return reply(502);
    }
    let decoded;
    try {
      decoded = deviceList.safeParse(await readBoundedJsonFromUnknown(upstream, { maxBytes: 65536 }));
    } catch { return reply(502); }
    if (!decoded.success) return reply(502);
    const after = await loadNativeSession(origin, handle);
    if (!after || after.userId !== session.userId
      || after.canonicalEmail !== session.canonicalEmail) return reply(401);
    const items = decoded.data.items.map(item => ({
      // Names the device to disconnect or rename; the shop checks that it belongs to this customer.
      hwid: item.hwid, name: item.name, platform: item.platform, os_version: item.os_version,
      device_model: item.device_model, app: item.app,
      created_at: item.created_at, last_fetched_at: item.last_fetched_at,
    }));
    return NextResponse.json({ items, total: decoded.data.total }, { headers: secureHeaders });
  } catch {
    return reply(503);
  }
}
