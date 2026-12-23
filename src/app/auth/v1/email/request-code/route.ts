import { readInviteCodes } from "../../invite-codes";
import { knownBrowserHeaders } from "../known-browser";
import { nativeEmailCodeEnabled } from "@/shared/edge/native-cabinet-preview";
import { createHash, randomBytes } from "node:crypto";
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
} from "@/app/_composition/remnashop-v1-runtime";

const inputSchema = z.object({
  email: z.string().trim().toLowerCase().max(255).email(),
  captchaToken: z.string().min(1).max(4096).optional(),
}).strict();

// Cold stock RemnaShop 1.1.1 callbacks on the isolated stand have completed
// between 4.1s and 13.4s. Keep this single upstream attempt below the browser's
// 18s request-code budget; never retry an ambiguous send.
const nativeRequestCodeTimeoutMs = 15_000;

function reply(status: number) {
  return new NextResponse(null, { status, headers: { "cache-control": "no-store" } });
}

export async function POST(request: Request) {
  if (!nativeEmailCodeEnabled(process.env)) return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415);

  let input;
  try {
    const text = await readBoundedResponseText(new Response(request.body, { headers: request.headers }), { maxBytes: 8192 });
    input = inputSchema.parse(JSON.parse(text));
  } catch {
    return reply(400);
  }

  const canonical = canonicalV1Email(input.email);
  try {
    const origin = new URL(process.env.CLEAN_PAY_V1_API_ORIGIN ?? "");
    if (origin.protocol !== "https:" || origin.href !== origin.origin + "/") return reply(503);
    await assertRateLimit({ action: "v1_email_code_client", limit: 10, windowSeconds: 600 });
    await assertRateLimit({ action: "v1_email_code_mailbox", email: canonical, limit: 1, windowSeconds: 60 });
    const invited = await readInviteCodes(request, new URL(getEnv().publicAppUrl).origin);
    const response = await credentialedFetch(new URL("/api/v1/auth/email/code", origin), {
      method: "POST", headers: { "content-type": "application/json", ...knownBrowserHeaders(request) }, cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(nativeRequestCodeTimeoutMs)]),
      body: JSON.stringify({ email: input.email, locale: "ru", captcha_token: input.captchaToken, ...invited }),
    });
    await cancelUpstreamResponseBody(response);
    if (response.status !== 204) return reply(502);

    const token = randomBytes(32).toString("hex");
    const key = "clean-pay:v1:email-attempt:" + createHash("sha256").update(token).digest("hex");
    const ttl = 600;
    const saved = await redisCommand(["SET", key, JSON.stringify({ email: input.email, canonical }), "NX", "EX", ttl]);
    if (saved !== "OK") return reply(503);
    const pending = reply(204);
    pending.cookies.set("__Host-cleanpay-v1-attempt", token, {
      secure: true, httpOnly: true, sameSite: "strict", path: "/", maxAge: ttl,
    });
    return pending;
  } catch (error) {
    return reply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
