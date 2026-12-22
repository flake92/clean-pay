import assert from 'node:assert/strict';
import test from 'node:test';
import { planMergeAliases } from './plan-merge-aliases.mjs';

const user = (id, merged_into_user_id) => ({ id, merged_into_user_id });

test('resolves chains without merging unrelated active users or publishing identifiers', () => {
  const rows = [user(48111, 48112), user(48112, 48113), user(48113, null), user(48114, null)];
  for (const input of [rows, [...rows].reverse()]) {
    const plan = planMergeAliases(input);
    assert.deepEqual(plan.report, { result: 'merge-graph-only', counts: { active: 2, aliases: 2 }, blockers: {} });
    assert.equal(plan.canonicalFor(48111), 48113);
    assert.equal(plan.canonicalFor(48112), 48113);
    assert.equal(plan.canonicalFor(48114), 48114);
    assert.equal(plan.canonicalFor(789), null);
    assert.doesNotMatch(JSON.stringify(plan), /4811/);
  }
});

test('rejects cycle and orphan together, exposing no partial mapping', () => {
  const rows = [user(1, 2), user(2, 1), user(3, 80), user(4, null)];
  assert.deepEqual(planMergeAliases(rows), {
    report: { result: 'blocked', blockers: { 'merge-cycle': 2, 'missing-merge-target': 1 } },
    canonicalFor: null,
  });
  assert.equal(planMergeAliases([user(5, 5)]).report.blockers['merge-cycle'], 1);
});

test('validates PG integer IDs and rejects duplicate rows', () => {
  const plan = planMergeAliases([user(10, null), user(10, null), user(2147483648, null), user(11, undefined)]);
  assert.deepEqual(plan.report.blockers, { 'duplicate-user-id': 1, 'invalid-user-link': 2 });
  assert.equal(plan.canonicalFor, null);
});

test('checks exactly 64 links and refuses the 65th independent of scan order', () => {
  const rows = Array.from({ length: 65 }, (_, i) => user(i + 1, i < 64 ? i + 2 : null));
  assert.equal(planMergeAliases(rows).canonicalFor(1), 65);
  const extended = [...rows, user(66, 1)];
  assert.deepEqual(planMergeAliases(extended).report.blockers, { 'merge-chain-over-64-hops': 1 });
  assert.deepEqual(planMergeAliases([...extended].reverse()).report.blockers, { 'merge-chain-over-64-hops': 1 });
  assert.deepEqual(planMergeAliases(rows, { maxRows: 64 }).report.blockers, { 'input-missing-or-over-row-cap': 1 });
});
