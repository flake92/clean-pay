import { NextResponse } from "next/server";
import {
  cancelUpstreamResponseBody, credentialedFetch, nativeOrigin, readBoundedResponseText,
} from "@/app/_composition/remnashop-v1-runtime";
import { nativeMarketingUnsubscribeEnabled } from "@/shared/edge/native-marketing-unsubscribe";

const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const reply = (status: number) => new NextResponse(null, { status, headers });

const tokenShape = /^[1-9]\d{0,18}\.[A-Za-z0-9_-]{43}$/u;
const oneClick = "List-Unsubscribe=One-Click";

export async function POST(request: Request) {
  if (!nativeMarketingUnsubscribeEnabled(process.env)) return reply(404);
  if (request.headers.has("next-action")) return reply(400);
  const type = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return reply(415);
  const query = [...new URL(request.url).searchParams];
  if (query.length !== 1 || query[0][0] !== "token" || !tokenShape.test(query[0][1])) return reply(400);
  try {
    const body = await readBoundedResponseText(new Response(request.body, { headers: request.headers }),
      { maxBytes: oneClick.length });
    if (body !== oneClick) return reply(400);
  } catch { return reply(400); }
  try {
    const upstreamUrl = new URL("/api/v1/unsubscribe", nativeOrigin());
    upstreamUrl.searchParams.set("token", query[0][1]);
    // The pinned stock endpoint, not CleanPay, validates the capability.
    // Forward neither browser credentials nor legacy session/CSRF values.
    const response = await credentialedFetch(upstreamUrl, {
      method: "POST", cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
    });
    await cancelUpstreamResponseBody(response);
    if (response.status === 204) return reply(204);
    if (response.status === 400 || response.status === 422) return reply(400);
    if (response.status === 429) return reply(429);
    return reply(503);
  } catch {
    return reply(503);
  }
}
