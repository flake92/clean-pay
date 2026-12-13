const CAP = 25_000;
const digest = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const id = value => Number.isSafeInteger(value) && value > 0;
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fields = (value, names) => isRecord(value)
  && Object.keys(value).length === names.length
  && names.every(name => Object.hasOwn(value, name));
const pair = entry => id(entry.legacyId) && id(entry.nativeId);
const block = reason => ({ report: { result: "blocked", reason }, bindings: null });

// Trusted inputs only: the caller must verify the hashes against the sealed
// archive and committed import and authenticate both receipt producers.
// This planner does not verify signatures, read databases or grant access.
export function planHistoryOwnerBindings(input = {}) {
  if (!fields(input, ["archiveSha256", "importSha256", "importedAccounts", "operatorDecisions"])) {
    return block("untrusted-or-unbounded-evidence");
  }
  const { archiveSha256, importSha256, importedAccounts, operatorDecisions } = input;
  if (!digest(archiveSha256) || !digest(importSha256) || archiveSha256 === importSha256
    || !Array.isArray(importedAccounts) || importedAccounts.length === 0 || importedAccounts.length > CAP
    || !Array.isArray(operatorDecisions) || operatorDecisions.length > CAP) return block("untrusted-or-unbounded-evidence");

  const byLegacy = new Map(), importedNative = new Set();
  for (const entry of importedAccounts) {
    if (!fields(entry, ["legacyId", "nativeId", "state"]) || !pair(entry)
      || (entry.state !== "migrated" && entry.state !== "quarantined")) return block("invalid-import-receipt");
    if (byLegacy.has(entry.legacyId) || importedNative.has(entry.nativeId)) return block("duplicate-import-identity");
    byLegacy.set(entry.legacyId, entry);
    importedNative.add(entry.nativeId);
  }
  const decisionLegacy = new Set(), decisionNative = new Set(), bindings = [];
  let withheld = 0;
  for (const entry of operatorDecisions) {
    if (!fields(entry, ["legacyId", "nativeId", "archiveSha256", "importSha256", "decision"]) || !pair(entry)
      || (entry.decision !== "approved" && entry.decision !== "revoked")) return block("invalid-operator-decision");
    if (entry.archiveSha256 !== archiveSha256 || entry.importSha256 !== importSha256) return block("receipt-scope-mismatch");
    if (decisionLegacy.has(entry.legacyId) || decisionNative.has(entry.nativeId)) return block("ambiguous-operator-decision");
    decisionLegacy.add(entry.legacyId);
    decisionNative.add(entry.nativeId);
    const imported = byLegacy.get(entry.legacyId);
    if (!imported || imported.nativeId !== entry.nativeId) return block("owner-pair-not-imported");
    if (entry.decision === "revoked") { withheld++; continue; }
    if (imported.state !== "migrated") return block("quarantined-owner-must-stay-unbound");
    bindings.push({ legacyId: entry.legacyId, nativeId: entry.nativeId, archiveSha256, importSha256 });
  }
  bindings.sort((a, b) => a.legacyId - b.legacyId);
  return {
    report: { result: "planning-only", approved: bindings.length, revoked: withheld,
      unreviewed: importedAccounts.length - decisionLegacy.size },
    bindings,
  };
}
