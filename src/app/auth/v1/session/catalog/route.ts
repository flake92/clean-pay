import { NextResponse } from "next/server";
import { baseCatalog } from "./schema";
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
const reply = (status: number) => new NextResponse(null, { status, headers: secureHeaders });

// Base catalog only. Currency prices are estimates before gateway/actor quote;
// a visible plan is not a checkout authorization or renewal recommendation.
export async function POST(request: Request) {
  if (!nativeCabinetReadSessionEnabled() || process.env.CLEAN_PAY_V1_BASE_CATALOG !== "true") return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  if (new URL(request.url).search) return reply(400);
  // A bodyless browser POST can reach App Router as an empty stream.
  // Keep the zero-byte limit: stream framing is not request payload.
  if (request.body !== null) {
    try {
      await readBoundedResponseText(new Response(request.body, { headers: request.headers }), { maxBytes: 0 });
    } catch { return reply(400); }
  }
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
      decoded = baseCatalog.safeParse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 65536 })));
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
