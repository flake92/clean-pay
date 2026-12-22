import { z } from "zod";
import { beginFixtureGiftCheckout } from "@/app/_composition/staging-gift-checkout-runtime";
import { getEnv, nativeSessionEnabled, readBoundedResponseText, validateRequestSource } from "@/app/_composition/remnashop-v1-runtime";
import { resolveVerifiedNativeGiftActor } from "../verified-actor";

const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const reply = (status: number) => new Response(null, { status, headers });
const requestShape = z.object({
  operationId: z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u),
  quoteHash: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

export async function POST(request: Request) {
  if (process.env.NODE_ENV === "production" || !nativeSessionEnabled()
    || process.env.CLEAN_PAY_V1_GIFT_FIXTURE_CHECKOUT !== "true") return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  if (new URL(request.url).search) return reply(400);
  if (request.headers.get("content-type")?.split(";", 1)[0].trim() !== "application/json") return reply(415);
  let input;
  try {
    input = requestShape.parse(JSON.parse(await readBoundedResponseText(new Response(request.body), { maxBytes: 512 })));
  } catch { return reply(400); }
  try {
    const actor = await resolveVerifiedNativeGiftActor(request);
    if (!actor.ok) return reply(actor.status);
    const result = await beginFixtureGiftCheckout(actor, input);
    if (result.status === "pending") return Response.json({ simulated: true, invoiceRef: result.externalId }, { headers, status: 202 });
    if (result.status === "verification-pending") return Response.json({ simulated: true, verificationPending: true }, { headers, status: 202 });
    if (result.status === "unauthorized") return reply(401);
    if (result.status === "conflict") return reply(409);
    return reply(503);
  } catch { return reply(503); }
}
