import { randomBytes } from "node:crypto";
import { z } from "zod";

import { readSignInRequest, signInReply } from "@/app/_composition/native-sign-in";
import {
  assertRateLimit, cancelUpstreamResponseBody, credentialedFetch, nativeOrigin, nativeSessionCookieOptions,
  readBoundedResponseText, redisCommand, ServiceError,
} from "@/app/_composition/remnashop-v1-runtime";
import { readNativeReferralAttribution } from "../../email/native-referral-attribution";
import { telegramLoginCookie, telegramLoginKey } from "../login-ticket";

const ticket = z.object({
  bot_url: z.string().max(256).regex(/^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\?start=[A-Za-z0-9_-]{1,128}$/u),
  token: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  expires_in: z.number().int().positive().max(3600),
});
const bindingCookie = /^deeplink_binding=([A-Za-z0-9._~-]{1,512})(?:;|$)/u;

/** Opens a sign-in the customer confirms in the bot; this browser alone can collect it. */
export async function POST(request: Request) {
  const read = await readSignInRequest(request, z.object({}).strict());
  if ("refused" in read) return read.refused;
  try {
    await assertRateLimit({ action: "v1_telegram_start", limit: 10, windowSeconds: 600 });
    const origin = nativeOrigin();
    const ref = await readNativeReferralAttribution(request, origin.origin);
    const upstream = await credentialedFetch(new URL("/api/v1/auth/telegram/deeplink", origin), {
      method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
      signal: AbortSignal.timeout(5000), body: JSON.stringify({ confirm_in_bot: true, ...(ref ? { ref } : {}) }),
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return signInReply(upstream.status === 429 ? 429 : [401, 403].includes(upstream.status) ? 409 : 502);
    }
    const bindings = upstream.headers.getSetCookie().map(value => bindingCookie.exec(value)?.[1]).filter(Boolean);
    const issued = ticket.parse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 8192 })));
    if (bindings.length !== 1) return signInReply(502);
    const proof = randomBytes(32).toString("hex");
    await redisCommand(["SET", telegramLoginKey(proof), JSON.stringify({ token: issued.token, binding: bindings[0] }),
      "EX", issued.expires_in]);
    const response = signInReply(200, { bot_url: issued.bot_url, expires_in: issued.expires_in });
    response.cookies.set(telegramLoginCookie, proof, { ...nativeSessionCookieOptions, maxAge: issued.expires_in });
    return response;
  } catch (error) {
    return signInReply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
