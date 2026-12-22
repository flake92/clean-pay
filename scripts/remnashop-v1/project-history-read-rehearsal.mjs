// Read-only synthetic migration rehearsal. Never used for payment decisions.
const kinds = { legacy: new Set(["NEW","RENEW","CHANGE","GIFT"]), native: new Set(["NEW","RENEW","CHANGE"]) };
const states = { legacy: new Set(["PENDING","COMPLETED","FAILED","CANCELED","REFUNDED"]), native: new Set(["PENDING","PAID","FAILED","CANCELED","REFUNDED"]) };
const currencies = new Set(["USD","RUB","XTR"]);
const isId = x => Number.isSafeInteger(x) && x > 0;
const max = 50;
const unavailable = () => ({ status: "unavailable", items: [] });
const centPrice = /^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/u;
const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;

/**
 * @typedef {{nativeId:number,legacyId:number}} OwnerProof
 * @typedef {{id:number,ownerId:number,status:string,kind:string,currency:string,total:string,createdAt:string}} LedgerRow
 * @param {{accountId?:number,verifiedLegacyOwners?:OwnerProof[],legacyRows?:LedgerRow[],nativeRows?:LedgerRow[],limit?:number}} [input]
 */
export function projectHistoryReadRehearsal({ accountId, verifiedLegacyOwners, legacyRows, nativeRows, limit = 20 } = {}) {
  // All arguments are internal, after auth and proof of account ownership;
  // an HTTP caller cannot supply a legacy owner set or an upstream row.
  if (!isId(accountId) || !Array.isArray(verifiedLegacyOwners) || verifiedLegacyOwners.length > max
      || !Array.isArray(legacyRows) || !Array.isArray(nativeRows) || legacyRows.length > max || nativeRows.length > max
      || !isId(limit) || limit > max) return unavailable();

  const owners = new Set();
  for (const record of verifiedLegacyOwners) {
    if (!record || record.nativeId !== accountId || !isId(record.legacyId) || owners.has(record.legacyId)) return unavailable();
    owners.add(record.legacyId);
  }
  const normalized = [], keys = new Set();
  for (const [source, rows] of [["legacy",legacyRows],["native",nativeRows]]) {
    for (const row of rows) {
      if (!row || !isId(row.id) || !isId(row.ownerId)
          || (source === "legacy" ? !owners.has(row.ownerId) : row.ownerId !== accountId)
          || !states[source].has(row.status) || !kinds[source].has(row.kind) || !currencies.has(row.currency)
          || typeof row.total !== "string" || !centPrice.test(row.total)
          || typeof row.createdAt !== "string" || !stamp.test(row.createdAt)
          || !Number.isFinite(Date.parse(row.createdAt))
          || new Date(row.createdAt).toISOString().slice(0,19) !== row.createdAt.slice(0,19)) return unavailable();
      const key = source + ":" + row.id;
      if (keys.has(key)) return unavailable();
      keys.add(key);
      const [whole, fraction = ""] = row.total.split(".");
      const [seconds, micros = ""] = row.createdAt.slice(0,-1).split(".");
      normalized.push({
        key, source, status: row.status, purchaseType: row.kind, currency: row.currency,
        amount: whole + "." + fraction.padEnd(2,"0"),
        createdAt: seconds + "." + micros.padEnd(6,"0") + "Z",
      });
    }
  }
  normalized.sort((a,b) => a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.key < b.key ? -1 : 1);
  // No "retry" action, provider identifier, token, refund handling or paid mapping.
  return { status: "read-only", items: normalized.slice(0,limit) };
}
