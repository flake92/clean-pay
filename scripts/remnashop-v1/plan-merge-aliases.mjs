const MAX_HOPS = 64;
const isUserId = id => Number.isSafeInteger(id) && id > 0 && id <= 2_147_483_647;

// Pure 0064 planning primitive. Values are internal migration data: do not
// serialize them, write audit aliases into the target, or authorize a login from them.
export function planMergeAliases(rows, { maxRows = 100_000 } = {}) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 100_000) throw new RangeError('Invalid row cap');
  if (!Array.isArray(rows) || rows.length > maxRows) {
    return { report: { result: 'blocked', blockers: { 'input-missing-or-over-row-cap': 1 } }, canonicalFor: null };
  }

  const links = new Map();
  const blockers = {};
  const add = name => { blockers[name] = (blockers[name] ?? 0) + 1; };
  for (const row of rows) {
    if (!row || !isUserId(row.id) || !(row.merged_into_user_id === null || isUserId(row.merged_into_user_id))) {
      add('invalid-user-link');
    } else if (links.has(row.id)) {
      add('duplicate-user-id');
    } else {
      links.set(row.id, row.merged_into_user_id);
    }
  }
  if (Object.keys(blockers).length) return { report: { result: 'blocked', blockers }, canonicalFor: null };

  const canonical = new Map();
  let active = 0;
  let aliases = 0;
  for (const [source, target] of links) {
    if (target === null) {
      active++;
      canonical.set(source, source);
      continue;
    }
    const seen = new Set();
    let node = source;
    let hops = 0;
    for (;;) {
      if (!links.has(node)) { add('missing-merge-target'); break; }
      if (seen.has(node)) { add('merge-cycle'); break; }
      const next = links.get(node);
      if (next === null) {
        aliases++;
        canonical.set(source, node);
        break;
      }
      if (hops >= MAX_HOPS) { add('merge-chain-over-64-hops'); break; }
      seen.add(node);
      node = next;
      hops++;
    }
  }
  if (Object.keys(blockers).length) return { report: { result: 'blocked', blockers }, canonicalFor: null };
  return {
    report: { result: 'merge-graph-only', counts: { active, aliases }, blockers },
    // The function holds the mapping in memory only; the report contains no IDs.
    canonicalFor: id => canonical.get(id) ?? null,
  };
}
