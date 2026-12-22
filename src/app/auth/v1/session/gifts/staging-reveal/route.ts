import { z } from "zod";
import { getEnv, nativeSessionEnabled, readBoundedResponseText, validateRequestSource } from "@/app/_composition/remnashop-v1-runtime";
import { revealFixtureGift } from "@/app/_composition/staging-gift-reveal-runtime";
import { resolveVerifiedNativeGiftActor } from "../verified-actor";

const headers = { "cache-control":"private, no-store", "x-content-type-options":"nosniff" };
const reply = (status: number) => new Response(null,{status,headers});
const inputShape = z.object({ operationId: z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u) }).strict();

export async function POST(request: Request) {
  if (process.env.NODE_ENV === "production" || !nativeSessionEnabled()
    || process.env.CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL !== "true") return reply(404);
  if (!validateRequestSource({headers:request.headers,trustedAppUrl:getEnv().publicAppUrl}).ok) return reply(403);
  if (new URL(request.url).search) return reply(400);
  if (request.headers.get("content-type")?.split(";",1)[0].trim() !== "application/json") return reply(415);
  let input;
  try {
    input = inputShape.parse(JSON.parse(await readBoundedResponseText(new Response(request.body),{maxBytes:256})));
  } catch { return reply(400); }
  try {
    const actor = await resolveVerifiedNativeGiftActor(request);
    if (!actor.ok) return reply(actor.status);
    const result = await revealFixtureGift(actor,input.operationId);
    if (result.status === "ready") return Response.json({simulated:true,code:result.code},{headers});
    if (result.status === "not-found") return reply(404);
    return reply(result.status === "unauthorized" ? 401 : 503);
  } catch { return reply(503); }
}
