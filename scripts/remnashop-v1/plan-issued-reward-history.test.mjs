import assert from 'node:assert/strict';
import test from 'node:test';
import { planIssuedRewardHistory } from './plan-issued-reward-history.mjs';

const key = '433f6fc3-5fc0-4b54-be72-a8ce366a191b';
const at = '2026-07-12T10:11:12.123456Z';
const after = '2026-07-12T10:11:12.123457Z';
function fixture() {
  return {
    rewards: [{ id: 71301, user_id: 81082, referral_id: 85621, origin_referral_id: 85621,
      source_transaction_id: 90212, target_subscription_id: 49232, level: 'FIRST',
      type: 'POINTS', amount: '987654321012.000', state: 'ISSUED', is_issued: true, refund_detected_at: null,
      created_at: at, issued_at: after, updated_at: after }],
    sourceTransactions: [{ id: 90212, payment_id: key, status: 'COMPLETED' }],
    targetTransactions: [{ id: 90212, idempotency_key: key, status: 'PAID' }],
    targetUserIds: [81082], projectedReferralIds: [85621], targetSubscriptionIds: [49232],
  };
}

test('projects exact amount and private provenance without exposing it in the report', () => {
  const result = planIssuedRewardHistory(fixture());
  assert.deepEqual(result.report, { result: 'reward-ledger-projection-only', count: 1, blockers: {} });
  assert.equal(result.rows[0].amount, '987654321012');
  assert.equal(result.rows[0].referrer_id, 81082);
  assert.equal(result.rows[0].payment_key, key);
  assert.equal(result.rows[0].subscription_id, 49232);
  assert.deepEqual(result.provenance, [{
    id: 71301, issued_at: after, source_transaction_id: 90212, origin_referral_id: 85621, level: 'FIRST',
  }]);
  assert.doesNotMatch(JSON.stringify(result.report), /433f6fc3|987654321012|81082/);
});

test('rejects fractional and overflowing amounts with no partial output', () => {
  const input = fixture();
  for (const amount of ['1.23','1000000000000','1e3','-1','0']) {
    input.rewards[0].amount = amount;
    const result = planIssuedRewardHistory(input);
    assert.deepEqual(result.report.blockers, { 'reward-amount-not-exact-target-integer': 1 });
    assert.equal(result.rows, null);
    assert.equal(result.provenance, null);
  }
});

test('blocks unissued, uncertain or refunded rewards instead of re-granting them', () => {
  const input = fixture();
  input.rewards[0].is_issued = false;
  assert.equal(planIssuedRewardHistory(input).report.blockers['reward-state-needs-disposition'], 1);
  input.rewards[0].is_issued = true;
  input.rewards[0].refund_detected_at = after;
  assert.equal(planIssuedRewardHistory(input).report.blockers['reward-state-needs-disposition'], 1);
});

test('requires already validated payment identity and entitlement references', () => {
  const input = fixture();
  input.targetTransactions[0].status = 'REFUNDED';
  assert.equal(planIssuedRewardHistory(input).report.blockers['reward-payment-link-unverified'], 1);
  input.targetTransactions[0].status = 'PAID';
  input.targetSubscriptionIds = [];
  assert.equal(planIssuedRewardHistory(input).report.blockers['reward-history-reference-missing'], 1);
});

test('blocks colliding v1 reward keys and requires explicit handling of unlinked history', () => {
  const input = fixture();
  input.rewards.push({ ...input.rewards[0], id: 71302 });
  assert.equal(planIssuedRewardHistory(input).report.blockers['target-reward-dedup-key-conflict'], 1);
  input.rewards.pop();
  input.rewards[0].source_transaction_id = null;
  assert.equal(planIssuedRewardHistory(input).report.blockers['reward-unlinked-history-needs-approval'], 1);
  input.allowUnlinkedHistorical = true;
  assert.equal(planIssuedRewardHistory(input).rows[0].payment_key, 'legacy:71301');
});
