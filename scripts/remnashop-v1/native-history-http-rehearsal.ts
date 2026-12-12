import { z } from "zod";
import { readBoundedJsonFromUnknown } from "../../src/backend/integrations/http/upstream-http";
import { projectHistoryReadRehearsal } from "./project-history-read-rehearsal.mjs";

type Session = { userId: number; accessToken: string };
type Dependencies = {
  authorize(request: Request): Promise<Session | null>;
  isCurrent(request: Request, session: Session): Promise<boolean>;
  validateSource(request: Request): boolean;
  // The actual authenticated native route; the request is passed without edits.
  nativeHistory(request: Request): Promise<Response>;
  // Authorized frozen evidence and rows. No caller-supplied mapping or account.
  readArchive(session: Session): Promise<unknown>;
};
const id = z.number().int().positive().safe();
const nativeRow = z.object({
  id, status: z.string(), final_price: z.string(), currency: z.string(), purchase_type: z.string(), created_at: z.iso.datetime(),
});
const nativeSchema = z.object({items:z.array(nativeRow).max(20),total:z.number().int().nonnegative().safe(),page:z.literal(1),page_size:z.literal(20)});
const archive = z.object({
  owners:z.array(z.object({nativeId:id,legacyId:id}).strict()).max(50),
  rows:z.array(z.object({
    id, ownerId:id, status:z.string(), kind:z.string(), currency:z.string(), total:z.string(), createdAt:z.iso.datetime(),
  })).max(50),
  complete:z.boolean(),
});
const response = (status: number, body: object) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function nativeHistoryHttpRehearsal(request: Request, deps: Dependencies) {
  if (process.env.NODE_ENV !== "test") return response(404, { outcome: "disabled" });
  if (request.method !== "POST") return response(405, { outcome: "method_not_allowed" });
  if (!deps.validateSource(request)) return response(403, { outcome: "wrong_source" });
  if (request.body !== null || new URL(request.url).search) return response(400, { outcome: "invalid_input" });
  try {
    const session = await deps.authorize(request);
    if (!session) return response(401, { outcome: "not_authenticated" });
    if (!await deps.isCurrent(request,session)) return response(401, { outcome: "not_authenticated" });
    const nativeResponse = await deps.nativeHistory(request);
    if (nativeResponse.status !== 200) {
      try { await nativeResponse.body?.cancel(); } catch { /* unused upstream body */ }
      return response(nativeResponse.status === 401 ? 401 : 503, { outcome: "unavailable" });
    }
    const native = nativeSchema.parse(await readBoundedJsonFromUnknown(nativeResponse, {maxBytes:65536}));
    if (native.items.length !== Math.min(native.total,native.page_size)) return response(503, { outcome: "unavailable" });
    // The verified native route and the archive query must share the same active session.
    if (!await deps.isCurrent(request,session)) return response(401, { outcome: "not_authenticated" });
    const old = archive.parse(await deps.readArchive(session));
    if (!await deps.isCurrent(request,session)) return response(401, { outcome: "not_authenticated" });
    const projected = projectHistoryReadRehearsal({
      accountId:session.userId, verifiedLegacyOwners:old.owners, legacyRows:old.rows, limit:20,
      nativeRows:native.items.map(x=>({ownerId:session.userId,id:x.id,status:x.status,kind:x.purchase_type,
        currency:x.currency,total:x.final_price,createdAt:x.created_at})),
    });
    if (projected.status !== "read-only") return response(503,{ outcome:"unavailable" });
    return response(200,{
      ...projected,
      complete:old.complete&&native.total===native.items.length&&old.rows.length+native.items.length<=20,
    });
  } catch {
    return response(503,{ outcome:"unavailable" });
  }
}
