import { NextResponse } from "next/server";
import { z } from "zod";
import {
  cancelUpstreamResponseBody, credentialedFetch, getEnv, isValidSubscriptionUrl, loadNativeSession,
  nativeOrigin, nativeCabinetReadSessionEnabled, readBoundedResponseText, readNativeSessionHandle,
  validateRequestSource,
  nativeFeatureEnabled,
} from "@/app/_composition/remnashop-v1-runtime";
import { happLink } from "./happ-link";

const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const reply = (status: number) => new NextResponse(null, { status, headers });

const item = z.object({
  id: z.number().int().positive().safe(),
  status: z.enum(["ACTIVE", "LIMITED", "EXPIRED", "DISABLED", "DELETED"]),
  expire_at: z.string().max(40).datetime({ offset: true }),
  paused_by_channel_leave: z.boolean(),
  url: z.string().max(2048),
});
const ownedList = z.object({
  items: z.array(item).max(100),
  total: z.number().int().nonnegative().safe(),
}).refine(value => value.total === value.items.length
  && new Set(value.items.map(s => s.id)).size === value.items.length);

export async function POST(request: Request) {
  if (!nativeCabinetReadSessionEnabled() || !nativeFeatureEnabled(process.env, "SUBSCRIPTION_CONNECT")) return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  const entries = [...new URL(request.url).searchParams];
  const id = Number(entries[0]?.[1]);
  if (entries.length !== 1 || entries[0][0] !== "subscription_id"
    || !/^[1-9]\d{0,15}$/u.test(entries[0][1]) || !Number.isSafeInteger(id)) return reply(400);

  // The App Router may represent a bodyless browser POST as an already-empty
  // stream. Reject payload bytes, not the presence of that stream wrapper.
  if (request.body !== null) {
    try {
      await readBoundedResponseText(new Response(request.body, { headers: request.headers }), { maxBytes: 0 });
    } catch { return reply(400); }
  }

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
      decoded = ownedList.safeParse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 65536 })));
    } catch { return reply(502); }
    if (!decoded.success) return reply(502);

    // Re-check the same local authorization before returning a private destination.
    const after = await loadNativeSession(origin, handle);
    if (!after || after.userId !== session.userId
      || after.canonicalEmail !== session.canonicalEmail) return reply(401);
    const selected = decoded.data.items.find(current => current.id === id);
    if (!selected || selected.status !== "ACTIVE" || selected.paused_by_channel_leave
      || Date.parse(selected.expire_at) <= Date.now()) return reply(404);

    // The existing origin allowlist is necessary, but don't accept raw alternate
    // URL syntax or fragments in a browser destination from this new boundary.
    if (!/^https:\/\//u.test(selected.url) || /[\u0000-\u0020\u007f\\#]/u.test(selected.url)
      || !isValidSubscriptionUrl(selected.url)) return reply(404);
    const url = new URL(selected.url).toString();
    return NextResponse.json({ url, happ: happLink(url) }, { headers });
  } catch {
    return reply(503);
  }
}
