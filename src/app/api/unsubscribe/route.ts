import { NextResponse } from "next/server";
import {
  readBoundedResponseText,
} from "@/app/_composition/remnashop-v1-runtime";
import { nativeMarketingCapabilityFromQuery, nativeMarketingOneClickForm, nativeMarketingUnsubscribeEnabled } from "@/shared/edge/native-marketing-unsubscribe";

import { sendNativeMarketingOptOut } from "@/app/_composition/native-marketing-opt-out";

const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const reply = (status: number) => new NextResponse(null, { status, headers });

export async function POST(request: Request) {
  if (!nativeMarketingUnsubscribeEnabled(process.env)) return reply(404);
  if (request.headers.has("next-action")) return reply(400);
  const type = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return reply(415);
  const token = nativeMarketingCapabilityFromQuery(new URL(request.url).searchParams);
  if (!token) return reply(400);
  try {
    const body = await readBoundedResponseText(new Response(request.body, { headers: request.headers }),
      { maxBytes: nativeMarketingOneClickForm.length });
    if (body !== nativeMarketingOneClickForm) return reply(400);
  } catch { return reply(400); }
  return reply(await sendNativeMarketingOptOut(token, request.signal));
}
