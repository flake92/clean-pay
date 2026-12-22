import { z } from "zod";

import { openNativeSession, readSignInRequest, signInReply } from "@/app/_composition/native-sign-in";
import {
  assertRateLimit, cancelUpstreamResponseBody, credentialedFetch, nativeOrigin, readBoundedResponseText, ServiceError,
} from "@/app/_composition/remnashop-v1-runtime";

/** Signs in from the bot's Mini App; RemnaShop verifies Telegram's signature and its age. */
export async function POST(request: Request) {
  const read = await readSignInRequest(request, z.object({ init_data: z.string().min(1).max(4096) }).strict());
  if ("refused" in read) return read.refused;
  try {
    await assertRateLimit({ action: "v1_telegram_miniapp", limit: 20, windowSeconds: 600 });
    const origin = nativeOrigin();
    const upstream = await credentialedFetch(new URL("/api/v1/auth/telegram", origin), {
      method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
      signal: AbortSignal.timeout(5000), body: JSON.stringify({ init_data: read.input.init_data, legal_locale: "ru" }),
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return signInReply(upstream.status === 429 ? 429 : upstream.status < 500 ? 401 : 502);
    }
    return await openNativeSession(origin, upstream.headers,
      JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 16384 })));
  } catch (error) {
    return signInReply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
