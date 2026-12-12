import { prisma } from "@/backend/database/prisma";

type OwnerScope = Readonly<{ origin: string; ownerId: number }>;

/** Dedicated metadata view only; no codes, settlement, or entitlement data. */
export function readNativeGiftMetadata(scope: OwnerScope): Promise<unknown> {
  const ownerId = scope.ownerId;
  const origin = new URL(scope.origin);
  if (origin.protocol !== "https:" || origin.origin !== scope.origin
    || !Number.isSafeInteger(ownerId) || ownerId < 1 || ownerId > 2147483647) {
    throw new TypeError("Invalid native gift metadata scope");
  }
  return prisma.$queryRaw`
    SELECT owner_id AS "ownerId", public_ref AS "publicRef",
           CASE WHEN state = 'AVAILABLE' AND expires_at <= CURRENT_TIMESTAMP THEN 'EXPIRED'
                ELSE state END AS status,
           duration_days AS "durationDays", plan_name AS "planName", expires_at AS "expiresAt"
    FROM cleanpay_gift_sidecar.owner_metadata
    WHERE provider_origin = ${origin.origin} AND owner_id = ${ownerId}
    ORDER BY public_ref
    LIMIT 51
  `;
}
