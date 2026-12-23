import { issuedBrowserMark, knownBrowserCookie, knownBrowserCookieOptions, knownBrowserHeaders } from "../known-browser";
import { nativeEmailCodeEnabled } from "@/shared/edge/native-cabinet-preview";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { canonicalV1Email } from "../canonical-email";
import {
  redisCommand,
  getEnv,
  ServiceError,
  cancelUpstreamResponseBody,
  credentialedFetch,
  readBoundedResponseText,
  assertRateLimit,
  validateRequestSource,
  closeNativeUpstreamSession,
  createNativeSession,
  nativeSessionCookie,
  nativeSessionCookieOptions,
  nativeCabinetReadSessionEnabled,
  remnashopV1Enabled,
  readNativeCabinetCookies,
} from "@/app/_composition/remnashop-v1-runtime";

const attemptCookie = "__Host-cleanpay-v1-attempt";
const requestInput = z.object({ code: z.string().regex(/^[0-9]{6}$/u) }).strict();
const storedAttempt = z.object({ email: z.string().max(255).email(), canonical: z.string().max(255).email() }).strict();
const access = z.object({ access_token: z.string().min(1).max(8192).regex(/^[A-Za-z0-9._~-]+$/u), expires_in: z.number().int().positive() });
const profile = z.object({ id: z.number().int().positive().safe(), email: z.string().max(255).email() });

function reply(status: number, clear = false) {
  const response = new NextResponse(null, { status, headers: { "cache-control": "no-store" } });
  if (clear) response.cookies.set(attemptCookie, "", { path: "/", maxAge: 0, secure: true, httpOnly: true, sameSite: "strict" });
  return response;
}

function readAttemptCookie(request: Request) {
  const matches = (request.headers.get("cookie") ?? "").split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(attemptCookie + "="));
  const value = matches[0]?.slice(attemptCookie.length + 1);
  return matches.length === 1 && value && /^[a-f0-9]{64}$/u.test(value) ? value : null;
}

export async function POST(request: Request) {
  if (!nativeEmailCodeEnabled(process.env)) return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415);
  const proof = readAttemptCookie(request);
  if (!proof) return reply(401, true);
  let input;
  try {
    input = requestInput.parse(JSON.parse(await readBoundedResponseText(
      new Response(request.body, { headers: request.headers }), { maxBytes: 1024 },
    )));
  } catch {
    return reply(400);
  }
  let consumed = false;
  try {
    const origin = new URL(process.env.CLEAN_PAY_V1_API_ORIGIN ?? "");
    if (origin.protocol !== "https:" || origin.href !== origin.origin + "/") return reply(503);
    await assertRateLimit({ action: "v1_email_verify_client", limit: 10, windowSeconds: 600 });
    const key = "clean-pay:v1:email-attempt:" + createHash("sha256").update(proof).digest("hex");
    consumed = true;
    const raw = await redisCommand(["GETDEL", key]); // one winner, including across web processes
    if (typeof raw !== "string") return reply(401, true);
    const attempt = storedAttempt.parse(JSON.parse(raw));
    if (canonicalV1Email(attempt.email) !== attempt.canonical) return reply(401, true);
    const verify = await credentialedFetch(new URL("/api/v1/auth/email/verify", origin), {
      method: "POST", headers: { "content-type": "application/json", ...knownBrowserHeaders(request) }, cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
      body: JSON.stringify({ email: attempt.email, code: input.code }),
    });
    if (verify.status !== 200) {
      await cancelUpstreamResponseBody(verify);
      // A mistyped digit must not cost the customer the whole letter. RemnaShop
      // itself counts the tries and expires the code.
      if (remnashopV1Enabled(process.env) && [400, 401].includes(verify.status)
        && await redisCommand(["SET", key, raw, "NX", "EX", 600]) === "OK") return reply(422);
      return reply([401, 403, 409].includes(verify.status) ? 401 : 502, true);
    }
    const cookies = readNativeCabinetCookies(verify.headers);
    if (!cookies) {
      await cancelUpstreamResponseBody(verify);
      return reply(502, true);
    }
    let sameMailbox = false;
    let retained = false;
    let cleanupAccepted = false;
    try {
      const session = access.parse(JSON.parse(await readBoundedResponseText(verify, { maxBytes: 16384 })));
      const response = await credentialedFetch(new URL("/api/v1/users/me", origin), {
        method: "GET", headers: { authorization: "Bearer " + session.access_token }, cache: "no-store",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
      });
      if (response.status === 200) {
        const me = profile.parse(JSON.parse(await readBoundedResponseText(response, { maxBytes: 32768 })));
        sameMailbox = canonicalV1Email(me.email) === attempt.canonical;
        if (sameMailbox && nativeCabinetReadSessionEnabled()) {
          const saved = await createNativeSession(origin, {
            accessToken: session.access_token, refresh: cookies.refresh, csrf: cookies.csrf,
            userId: me.id, canonicalEmail: attempt.canonical,
          }, session.expires_in);
          if (!saved) return reply(503, true);
          const result = reply(204, true);
          result.cookies.set(nativeSessionCookie, saved.handle, { ...nativeSessionCookieOptions, maxAge: saved.seconds });
          const mark = issuedBrowserMark(verify.headers);
          if (mark) result.cookies.set(knownBrowserCookie, mark, knownBrowserCookieOptions);
          retained = true;
          return result;
        }
      } else {
        await cancelUpstreamResponseBody(response);
      }
    } finally {
      if (!retained) cleanupAccepted = await closeNativeUpstreamSession(origin, cookies);
    }
    if (!cleanupAccepted) return reply(502, true);
    // Diagnostic only. Do not forward upstream tokens/cookies and do not mint
    // a CleanPay session; native session persistence/refresh are separate work.
    return reply(sameMailbox ? 204 : 401, true);
  } catch (error) {
    return reply(error instanceof ServiceError && error.status === 429 ? 429 : 503, consumed);
  }
}
