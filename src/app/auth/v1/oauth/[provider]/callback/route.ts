import { z } from "zod";

import { openNativeSession, readSignInRequest, signInReply } from "@/app/_composition/native-sign-in";
import {
  assertRateLimit, cancelUpstreamResponseBody, credentialedFetch, nativeOrigin, nativeSessionCookieOptions,
  readBoundedResponseText, redisCommand, ServiceError,
} from "@/app/_composition/remnashop-v1-runtime";
import { oauthLoginCookie, oauthLoginKey, oauthLoginRecord, readOAuthLoginProof, readOAuthProvider } from "../../login-state";

const answer = z.object({ code: z.string().min(1).max(2048), state: z.string().min(1).max(256) }).strict();

/** Finishes the sign-in the same browser started. An attempt works once, whatever comes of it. */
export async function POST(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  const read = await readSignInRequest(request, answer);
  if ("refused" in read) return read.refused;
  const provider = readOAuthProvider((await params).provider);
  if (!provider) return signInReply(404);
  const proof = readOAuthLoginProof(request);
  if (!proof) return signInReply(401);
  try {
    await assertRateLimit({ action: "v1_oauth_callback", limit: 20, windowSeconds: 600 });
    const stored = await redisCommand(["GETDEL", oauthLoginKey(proof)]);
    if (typeof stored !== "string") return signInReply(401);
    const attempt = oauthLoginRecord.parse(JSON.parse(stored));
    if (attempt.provider !== provider) return signInReply(401);
    const origin = nativeOrigin();
    const upstream = await credentialedFetch(new URL(`/api/v1/auth/oauth/${provider}/callback`, origin), {
      // RemnaShop asks the provider itself before it answers.
      method: "POST", cache: "no-store", signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json", cookie: "oauth_binding=" + attempt.binding },
      body: JSON.stringify({ ...read.input, legal_locale: "ru" }),
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return signInReply(upstream.status === 429 ? 429 : upstream.status < 500 ? 401 : 502);
    }
    const response = await openNativeSession(origin, upstream.headers,
      JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 16384 })));
    response.cookies.set(oauthLoginCookie, "", { ...nativeSessionCookieOptions, maxAge: 0 });
    return response;
  } catch (error) {
    return signInReply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
