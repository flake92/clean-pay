import { z } from "zod";
import { getEnv, nativeSessionEnabled, readBoundedResponseText, validateRequestSource } from "@/app/_composition/remnashop-v1-runtime";
import { redeemFixtureGift } from "@/app/_composition/staging-gift-redeem-runtime";
import { resolveVerifiedNativeGiftActor } from "../verified-actor";

export const runtime = "nodejs";
const headers = { "cache-control":"private, no-store", "x-content-type-options":"nosniff" };
const reply = (status: number) => new Response(null,{status,headers});
const inputShape = z.object({
  operationId: z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u),
  code: z.string().regex(/^[\x21-\x7e]{1,128}$/u),
}).strict();

export async function POST(request: Request) {
  if (process.env.NODE_ENV === "production" || !nativeSessionEnabled()
    || process.env.CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM !== "true") return reply(404);
  if (!validateRequestSource({headers:request.headers,trustedAppUrl:getEnv().publicAppUrl}).ok) return reply(403);
  if (new URL(request.url).search) return reply(400);
  if (request.headers.get("content-type")?.split(";",1)[0].trim() !== "application/json") return reply(415);
  let input;
  try {
    input = inputShape.parse(JSON.parse(await readBoundedResponseText(new Response(request.body),{maxBytes:1024})));
  } catch { return reply(400); }
  try {
    const actor = await resolveVerifiedNativeGiftActor(request);
    if (!actor.ok) return reply(actor.status);
    const result = await redeemFixtureGift(actor,input);
    if (result === "RECORDED") return Response.json({simulated:true,recorded:true},{headers});
    if (result === "NOT_AVAILABLE") return reply(404);
    return reply(result === "unauthorized" ? 401 : 503);
  } catch { return reply(503); }
}
