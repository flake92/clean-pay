import { z } from "zod";

import { openNativeSession, readSignInRequest, signInReply } from "@/app/_composition/native-sign-in";
import {
  assertRateLimit, cancelUpstreamResponseBody, credentialedFetch, nativeOrigin, nativeSessionCookieOptions,
  readBoundedResponseText, redisCommand, ServiceError,
} from "@/app/_composition/remnashop-v1-runtime";
import { readTelegramLoginProof, telegramLoginCookie, telegramLoginKey, telegramLoginTicket } from "../login-ticket";

/** 202: not confirmed yet. 204: signed in. 401: refused or expired, start again. */
export async function POST(request: Request) {
  const read = await readSignInRequest(request, z.object({}).strict());
  if ("refused" in read) return read.refused;
  const proof = readTelegramLoginProof(request);
  if (!proof) return signInReply(401);
  try {
    await assertRateLimit({ action: "v1_telegram_check", sessionId: proof, limit: 60, windowSeconds: 60 });
    const stored = await redisCommand(["GET", telegramLoginKey(proof)]);
    if (typeof stored !== "string") return signInReply(401);
    const ticket = telegramLoginTicket.parse(JSON.parse(stored));
    const origin = nativeOrigin();
    const upstream = await credentialedFetch(new URL("/api/v1/auth/telegram/actions/check", origin), {
      method: "POST", cache: "no-store", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", cookie: "deeplink_binding=" + ticket.binding },
      body: JSON.stringify({ token: ticket.token, legal_locale: "ru" }),
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      // A busy or restarting shop says nothing about the sign-in: keep waiting.
      if (upstream.status === 429 || upstream.status >= 500) return signInReply(202);
      await redisCommand(["DEL", telegramLoginKey(proof)]);
      return signInReply(401);
    }
    const answer = z.object({ session: z.unknown().nullish() })
      .parse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 16384 })));
    if (answer.session === null || answer.session === undefined) return signInReply(202);
    await redisCommand(["DEL", telegramLoginKey(proof)]);
    const response = await openNativeSession(origin, upstream.headers, answer.session);
    response.cookies.set(telegramLoginCookie, "", { ...nativeSessionCookieOptions, maxAge: 0 });
    return response;
  } catch (error) {
    return signInReply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
