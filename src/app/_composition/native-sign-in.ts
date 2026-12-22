import { NextResponse } from "next/server";
import { z } from "zod";

import { canonicalV1Email } from "@/app/auth/v1/email/canonical-email";
import {
  cancelUpstreamResponseBody, closeNativeUpstreamSession, createNativeSession, credentialedFetch, getEnv,
  nativeSessionCookie, nativeSessionCookieOptions, readBoundedResponseText, readNativeCabinetCookies,
  remnashopV1Enabled, validateRequestSource,
} from "./remnashop-v1-runtime";

const issuedAccess = z.object({
  access_token: z.string().min(1).max(8192).regex(/^[A-Za-z0-9._~-]+$/u), expires_in: z.number().int().positive(),
});
const owner = z.object({ id: z.number().int().positive().safe(), email: z.string().max(255).email().nullable() });

export const signInReply = (status: number, body?: object) => body
  ? NextResponse.json(body, { status, headers: { "cache-control": "no-store" } })
  : new NextResponse(null, { status, headers: { "cache-control": "no-store" } });

/** The checks every v1 sign-in route starts with; returns the parsed body or a refusal. */
export async function readSignInRequest<S extends z.ZodType>(
  request: Request, schema: S,
): Promise<{ refused: NextResponse } | { input: z.infer<S> }> {
  if (!remnashopV1Enabled(process.env)) return { refused: signInReply(404) };
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) {
    return { refused: signInReply(403) };
  }
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return { refused: signInReply(415) };
  }
  try {
    return { input: schema.parse(JSON.parse(await readBoundedResponseText(
      new Response(request.body, { headers: request.headers }), { maxBytes: 8192 },
    ))) };
  } catch { return { refused: signInReply(400) }; }
}

/** Turns a session RemnaShop has just issued into ours, or revokes it. */
export async function openNativeSession(origin: URL, upstreamHeaders: Headers, issued: unknown) {
  const cookies = readNativeCabinetCookies(upstreamHeaders);
  if (!cookies) return signInReply(502);
  let kept = false;
  try {
    const access = issuedAccess.parse(issued);
    const response = await credentialedFetch(new URL("/api/v1/users/me", origin), {
      method: "GET", headers: { authorization: "Bearer " + access.access_token }, cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200) {
      await cancelUpstreamResponseBody(response);
      return signInReply([401, 403].includes(response.status) ? 401 : 502);
    }
    const me = owner.parse(JSON.parse(await readBoundedResponseText(response, { maxBytes: 32768 })));
    const saved = await createNativeSession(origin, {
      accessToken: access.access_token, refresh: cookies.refresh, csrf: cookies.csrf, userId: me.id,
      canonicalEmail: me.email === null ? null : canonicalV1Email(me.email),
    }, access.expires_in);
    if (!saved) return signInReply(503);
    kept = true;
    const result = signInReply(204);
    result.cookies.set(nativeSessionCookie, saved.handle, { ...nativeSessionCookieOptions, maxAge: saved.seconds });
    return result;
  } catch {
    return signInReply(502);
  } finally {
    if (!kept) await closeNativeUpstreamSession(origin, cookies).catch(() => false);
  }
}
