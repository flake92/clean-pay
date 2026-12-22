import { randomBytes } from "node:crypto";
import { z } from "zod";

import { readSignInRequest, signInReply } from "@/app/_composition/native-sign-in";
import {
  assertRateLimit, cancelUpstreamResponseBody, credentialedFetch, nativeOrigin, nativeSessionCookieOptions,
  readBoundedResponseText, redisCommand, ServiceError,
} from "@/app/_composition/remnashop-v1-runtime";
import { oauthAuthorizeUrls } from "@/shared/auth/oauth-providers";
import { readInviteCodes } from "../../../invite-codes";
import { oauthLoginCookie, oauthLoginKey, oauthLoginSeconds, readOAuthProvider } from "../../login-state";

const bindingCookie = /^oauth_binding=([A-Za-z0-9._~-]{1,512})(?:;|$)/u;

/** Sends the customer to the provider; only this browser can finish the sign-in. */
export async function POST(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  const read = await readSignInRequest(request, z.object({}).strict());
  if ("refused" in read) return read.refused;
  const provider = readOAuthProvider((await params).provider);
  if (!provider) return signInReply(404);
  try {
    await assertRateLimit({ action: "v1_oauth_start", limit: 10, windowSeconds: 600 });
    const origin = nativeOrigin();
    const invited = await readInviteCodes(request, origin.origin);
    const upstream = await credentialedFetch(new URL(`/api/v1/auth/oauth/${provider}/authorize`, origin), {
      method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
      signal: AbortSignal.timeout(5000), body: JSON.stringify({ audience: "cabinet", ...invited }),
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return signInReply(upstream.status === 429 ? 429 : upstream.status < 500 ? 409 : 502);
    }
    const bindings = upstream.headers.getSetCookie().map(value => bindingCookie.exec(value)?.[1]).filter(Boolean);
    const { url } = z.object({ url: z.string().max(4096).url() })
      .parse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 8192 })));
    const target = new URL(url);
    if (bindings.length !== 1 || target.origin + target.pathname !== oauthAuthorizeUrls[provider]) return signInReply(502);
    const proof = randomBytes(32).toString("hex");
    await redisCommand(["SET", oauthLoginKey(proof), JSON.stringify({ provider, binding: bindings[0] }), "EX", oauthLoginSeconds]);
    const response = signInReply(200, { url: target.href });
    response.cookies.set(oauthLoginCookie, proof, { ...nativeSessionCookieOptions, maxAge: oauthLoginSeconds });
    return response;
  } catch (error) {
    return signInReply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
