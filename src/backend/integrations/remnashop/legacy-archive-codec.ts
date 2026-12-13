import { z } from "zod";
const limit = 20;
const id = z.number().int().positive().safe();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/u)
  .refine((value) => Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19));
export const archiveSnapshot = z.object({
  stamp: z.object({
    target: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,95}$/u),
    generation: id,
    archiveSha256: digest,
    importSha256: digest,
  }).strict(),
  nativeAccountId: id,
  legacyOwnerIds: z.array(id).min(1).max(50),
  complete: z.boolean(),
  rows: z.array(z.object({
    id,
    ownerId: id,
    status: z.enum(["PENDING", "COMPLETED", "FAILED", "CANCELED", "REFUNDED"]),
    kind: z.enum(["NEW", "RENEW", "CHANGE", "GIFT"]),
    currency: z.enum(["USD", "RUB", "XTR"]),
    amount: z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/u),
    createdAt: timestamp,
  }).strict()).max(limit),
}).strict();
