import { verifyHistoryOwnerEvidence } from "./verify-history-owner-evidence.mjs";

const CAP = 25_000;
const longCode = value => typeof value === "string" && /^[A-Za-z0-9]{17,64}$/u.test(value);
const shortCode = value => typeof value === "string" && /^[A-Za-z0-9]{3,16}$/u.test(value);
const id = value => Number.isSafeInteger(value) && value > 0;
const fields = (value, names) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const stop = reason => ({ report: { result: "blocked", reason }, resolve: null });

// Offline only. Observations must come from the complete, independently verified
// source/target snapshots for evidence.scope. Never take them from an HTTP caller
// or treat the result as a login, attribution, credit or permission decision.
export function planReferralAliases(input) {
  if (!fields(input, ["evidence", "legacy", "native"]) || !Array.isArray(input.legacy)
      || !Array.isArray(input.native) || input.legacy.length > CAP || input.native.length > CAP) {
    return stop("bad-or-unbounded-snapshot");
  }
  const { evidence, legacy, native } = input;
  const owners = verifyHistoryOwnerEvidence(evidence);
  if (!owners.bindings) return stop("owner-evidence-rejected");
  const approved = new Map(owners.bindings.map(pair => [pair.legacyId, pair.nativeId]));
  const targets = new Map(), currentCodes = new Set();
  for (const row of native) {
    if (!fields(row, ["id", "code", "active"]) || !id(row.id) || typeof row.active !== "boolean"
        || !(row.code === null || shortCode(row.code))) return stop("invalid-native-observation");
    if (targets.has(row.id) || (row.code !== null && currentCodes.has(row.code))) {
      return stop("ambiguous-native-code-or-owner");
    }
    targets.set(row.id, row);
    if (row.code !== null) currentCodes.add(row.code);
  }
  const sources = new Set(), observedLongCodes = new Set(), resolved = new Map();
  let inactive = 0;
  for (const row of legacy) {
    if (!fields(row, ["id", "code", "active"]) || !id(row.id) || typeof row.active !== "boolean"
        || !longCode(row.code)) return stop("invalid-legacy-long-code-observation");
    if (sources.has(row.id) || observedLongCodes.has(row.code)) return stop("ambiguous-legacy-code-or-owner");
    sources.add(row.id);
    observedLongCodes.add(row.code);
    if (!row.active) { inactive++; continue; }
    const target = targets.get(approved.get(row.id));
    if (!target || !target.active || !shortCode(target.code)) return stop("active-legacy-owner-not-bound");
    resolved.set(row.code, target.code);
  }
  return {
    report: { result: "offline-alias-plan-only", mapped: resolved.size, inactive },
    resolve: oldCode => longCode(oldCode) ? resolved.get(oldCode) ?? null : null,
  };
}
