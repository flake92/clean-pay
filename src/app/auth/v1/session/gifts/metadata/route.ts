import { z } from "zod";
import { resolveVerifiedNativeGiftActor } from "../verified-actor";
import {
  getEnv, nativeSessionEnabled, validateRequestSource, readNativeGiftMetadata,
} from "@/app/_composition/remnashop-v1-runtime";

const id = z.number().int().min(1).max(2147483647);
const row = z.object({
  ownerId: id,
  publicRef: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/u),
  status: z.enum(["AVAILABLE", "HISTORICAL_HOLD", "EXPIRED", "UNAVAILABLE"]),
  durationDays: z.number().int().min(0).max(2147483647),
  planName: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]*$/u),
  expiresAt: z.date().nullable(),
}).strict();
const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const reply = (status: number) => new Response(null, { status, headers });

/** Staging read-only only. Does not grant, reveal, redeem or create a gift. */
export async function POST(request: Request) {
  if (!nativeSessionEnabled() || process.env.CLEAN_PAY_V1_GIFT_METADATA !== "true") return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  if (new URL(request.url).search || request.body !== null) return reply(400);
  try {
    const actor = await resolveVerifiedNativeGiftActor(request);
    if (!actor.ok) return reply(actor.status);
    const decoded = z.array(row).max(50).safeParse(await readNativeGiftMetadata({
      origin: actor.origin, ownerId: actor.accountId,
    }));
    if (!await actor.stillCurrent()) return reply(401);
    if (!decoded.success || decoded.data.some(e => e.ownerId !== actor.accountId)
      || new Set(decoded.data.map(e => e.publicRef)).size !== decoded.data.length) return reply(503);
    const items = decoded.data.map(({ publicRef, status, durationDays, planName, expiresAt }) =>
      ({ publicRef, status, durationDays, planName, expiresAt: expiresAt?.toISOString() ?? null }));
    return Response.json({ items }, { headers });
  } catch {
    return reply(503);
  }
}
