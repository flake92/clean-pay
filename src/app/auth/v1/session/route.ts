import { NextResponse } from "next/server";
import { z } from "zod";
import { canonicalV1Email } from "../email/canonical-email";
import {
  getEnv,
  cancelUpstreamResponseBody,
  credentialedFetch,
  readBoundedResponseText,
  closeNativeUpstreamSession,
  loadNativeSession,
  nativeOrigin,
  nativeSessionCookie,
  nativeRefreshEnabled,
  nativeSessionCookieOptions,
  nativeCabinetReadSessionEnabled,
  readNativeSessionHandle,
  refreshNativeSession,
  validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";

const profile = z.object({ id: z.number().int().positive().safe(), email: z.string().max(255).email().nullable() });
const headers = { "cache-control": "no-store" };

function status(code: number, clear = false) {
  const response = new NextResponse(null, { status: code, headers });
  if (clear) response.cookies.set(nativeSessionCookie, "", { ...nativeSessionCookieOptions, maxAge: 0 });
  return response;
}
function authorizedOrigin(request: Request) {
  return validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok;
}

export async function POST(request: Request) {
  if (!nativeCabinetReadSessionEnabled()) return status(404);
  if (!authorizedOrigin(request)) return status(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return status(401, true);
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return status(401, !nativeRefreshEnabled());
    const upstream = await credentialedFetch(new URL("/api/v1/users/me", origin), {
      method: "GET", headers: { authorization: "Bearer " + session.accessToken },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]), cache: "no-store",
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return status(upstream.status === 401 || upstream.status === 403 ? 401 : 502);
    }
    const user = profile.parse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 32768 })));
    if (user.id !== session.userId || (user.email === null ? null : canonicalV1Email(user.email)) !== session.canonicalEmail) return status(401);
    return NextResponse.json({ id: user.id, email: user.email }, { headers });
  } catch {
    return status(503);
  }
}

export async function PATCH(request: Request) {
  if (!nativeRefreshEnabled()) return status(404);
  if (!authorizedOrigin(request)) return status(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return status(401);
  try {
    const result = await refreshNativeSession(nativeOrigin(), handle);
    if (result === "busy") return status(409);
    if (result === "missing") return status(401);
    if (result === "upstream-error") return status(502);
    return status(204);
  } catch {
    return status(503);
  }
}

export async function DELETE(request: Request) {
  if (!nativeCabinetReadSessionEnabled()) return status(404);
  if (!authorizedOrigin(request)) return status(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return status(204, true);
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle, true);
    if (session) {
      try {
        if (!await closeNativeUpstreamSession(origin, session)) return status(502, true);
      } catch {
        return status(502, true);
      }
    }
    return status(204, true);
  } catch {
    // Keep the handle if Redis or config failed before revocation. A retry can
    // still perform the atomic invalidation rather than only clear the browser.
    return status(503);
  }
}
