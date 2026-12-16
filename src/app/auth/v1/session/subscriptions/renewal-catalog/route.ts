import { NextResponse } from "next/server";
import { z } from "zod";
import {
  assertRateLimit,
  cancelUpstreamResponseBody,
  credentialedFetch,
  getEnv,
  loadNativeSession,
  nativeOrigin,
  nativeCabinetReadSessionEnabled,
  readBoundedResponseText,
  readNativeSessionHandle,
  ServiceError,
  validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";
import { baseCatalog } from "../../catalog/schema";

const id = z.number().int().min(1).max(2147483647);
const selection = z.object({ subscription_id: id }).strict();
const own = z.object({
  items: z.array(z.object({ id })).max(100),
  total: z.number().int().nonnegative().safe(),
}).refine(value => value.total === value.items.length && new Set(value.items.map(row => row.id)).size === value.items.length);
const headers = { "cache-control": "no-store" };
const reply = (status: number) => new NextResponse(null, { status, headers });

async function readBoundedJson(response: Response) {
  return JSON.parse(await readBoundedResponseText(response, { maxBytes: 65536 })) as unknown;
}

export async function POST(request: Request) {
  if (!nativeCabinetReadSessionEnabled() || process.env.CLEAN_PAY_V1_RENEWAL_QUOTE !== "true"
    || process.env.CLEAN_PAY_V1_RENEWAL_CATALOG !== "true") return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  if (new URL(request.url).search) return reply(400);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415);
  let picked;
  try {
    picked = selection.parse(JSON.parse(await readBoundedResponseText(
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
    await assertRateLimit({ action: "v1_renewal_catalog", sessionId: String(session.userId), limit: 20, windowSeconds: 60 });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
    const read = (url: URL) => credentialedFetch(url, {
      method: "GET", headers: { authorization: "Bearer " + session.accessToken }, signal, cache: "no-store",
    });
    const belongs = async () => {
      const response = await read(new URL("/api/v1/subscriptions/me", origin));
      if (response.status !== 200) {
        await cancelUpstreamResponseBody(response);
        return response.status === 401 || response.status === 403 ? 401 : 502;
      }
      try {
        const ids = own.parse(await readBoundedJson(response));
        return ids.items.some(row => row.id === picked.subscription_id) ? 200 : 404;
      } catch { return 502; }
    };
    const accepted = await belongs();
    if (accepted !== 200) return reply(accepted);
    if (!await stillCurrent()) return reply(401);
    const url = new URL("/api/v1/plans/catalog", origin);
    url.searchParams.set("renew_subscription_id", String(picked.subscription_id));
    const upstream = await read(url);
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      if (upstream.status === 401 || upstream.status === 403) return reply(401);
      return reply(upstream.status === 400 || upstream.status === 404 ? 404 : 502);
    }
    let catalog;
    try { catalog = baseCatalog.parse(await readBoundedJson(upstream)); }
    catch { return reply(502); }
    if (!await stillCurrent()) return reply(401);
    const rechecked = await belongs();
    if (!await stillCurrent()) return reply(401);
    if (rechecked !== 200) return reply(rechecked);
    return NextResponse.json({ ...catalog, subscription_id: picked.subscription_id }, { headers });
  } catch (error) {
    return reply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
