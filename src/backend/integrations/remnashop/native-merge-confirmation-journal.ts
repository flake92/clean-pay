import { prisma } from "@/backend/database/prisma";

type ConfirmationId = { attemptHash: string; pairHash: string };
export type NativeMergeConfirmationState = "CLAIMED" | "ACKNOWLEDGED" | "UNCERTAIN" | "RECONCILED";
type DispatchOutcome = "ACKNOWLEDGED" | "UNCERTAIN";
const digest = /^[a-f0-9]{64}$/u;

function checkId(id: ConfirmationId) {
  if (!digest.test(id.attemptHash) || !digest.test(id.pairHash)) {
    throw new TypeError("Invalid native merge journal scope");
  }
}

export async function claimNativeMergeConfirmation(id: ConfirmationId): Promise<boolean> {
  checkId(id);
  // A conflict on either the specific attempt or stable pair means no dispatch.
  return await prisma.$executeRaw`
    INSERT INTO "NativeMergeConfirmation" ("attemptHash", "pairHash")
    VALUES (${id.attemptHash}, ${id.pairHash})
    ON CONFLICT DO NOTHING
  ` === 1;
}

export async function recordNativeMergeDispatchOutcome(id: ConfirmationId, outcome: DispatchOutcome): Promise<boolean> {
  checkId(id);
  if (outcome !== "ACKNOWLEDGED" && outcome !== "UNCERTAIN") throw new TypeError("Invalid native merge dispatch outcome");
  return await prisma.$executeRaw`
    UPDATE "NativeMergeConfirmation"
       SET "status" = ${outcome}, "resolvedAt" = CURRENT_TIMESTAMP
     WHERE "attemptHash" = ${id.attemptHash} AND "pairHash" = ${id.pairHash} AND "status" = 'CLAIMED'
  ` === 1;
}

export async function readNativeMergeConfirmation(id: ConfirmationId): Promise<NativeMergeConfirmationState | null> {
  checkId(id);
  const rows = await prisma.$queryRaw<Array<{ status: unknown }>>`
    SELECT "status" FROM "NativeMergeConfirmation"
     WHERE "attemptHash" = ${id.attemptHash} AND "pairHash" = ${id.pairHash}
  `;
  if (rows.length === 0) return null;
  const state = rows.length === 1 ? rows[0].status : null;
  if (state === "CLAIMED" || state === "ACKNOWLEDGED" || state === "UNCERTAIN" || state === "RECONCILED") return state;
  throw new Error("Unrecognized native merge journal state");
}
