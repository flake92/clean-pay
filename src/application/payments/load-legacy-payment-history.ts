import type { LegacyPaymentHistory } from "@/application/payments/ports/legacy-payment-history";

const limit = 20;
const unavailable = () => ({ status: "unavailable" } as const);
const notAuthenticated = () => ({ status: "not_authenticated" } as const);

/** Legacy-only display. This contract does not install an HTTP route or decide ledger state. */
export async function loadLegacyPaymentHistory(gateway: LegacyPaymentHistory) {
  try {
    const actor = await gateway.authenticate();
    if (!actor || (!Number.isSafeInteger(actor.nativeAccountId) || actor.nativeAccountId < 1) || !actor.sessionFence) {
      return notAuthenticated();
    }
    const acceptedActor = { ...actor };
    const result = await gateway.readBoundRows(acceptedActor.nativeAccountId, limit);
    if (!result || result.nativeAccountId !== acceptedActor.nativeAccountId) {
      return unavailable();
    }

    const { legacyOwnerIds, rows, stamp, complete } = result;
    const owners = new Set(legacyOwnerIds);
    if (owners.size !== legacyOwnerIds.length || new Set(rows.map((row) => row.id)).size !== rows.length
      || rows.some((row) => !owners.has(row.ownerId))) return unavailable();

    const items = rows.map(({ id: internalId, ownerId: _owner, amount, createdAt, ...display }) => {
      const [whole, fraction = ""] = amount.split(".");
      const [seconds, micros = ""] = createdAt.slice(0, -1).split(".");
      return {
        internalId,
        ...display,
        amount: whole + "." + fraction.padEnd(2, "0"),
        createdAt: seconds + "." + micros.padEnd(6, "0") + "Z",
      };
    }).sort((a, b) => a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.internalId - b.internalId)
      .map(({ internalId: _id, ...display }) => ({ source: "legacy" as const, ...display }));

    const release = await gateway.authorizeRelease(acceptedActor, stamp);
    if (release === "session-closed") return notAuthenticated();
    if (release !== "current") return unavailable();
    return { status: "read-only", complete, items } as const;
  } catch {
    return unavailable();
  }
}
