import assert from 'node:assert/strict';
import test from 'node:test';
import { projectPayment, projectPayments } from './project-payment.mjs';

const paid = {
  id: 7, user_id: 12, is_test: true,
  payment_id: '753DCE32-538F-4A0C-A418-6AF2EA50E067',
  status: 'COMPLETED', fulfillment_status: 'SUCCEEDED',
  fulfillment_completed_at: '2026-12-11T08:45:04.123456Z',
  cancellation_reason: null, purchase_type: 'RENEW',
  gateway_type: 'YOOKASSA', currency: 'RUB',
  base_price_text: '00030.05', final_price_text: '20.0200',
};

test('preserves payment alias, exact price and separate microsecond fulfillment timestamp', () => {
  const outcome = projectPayment({ ...paid, fulfillment_token_hash: 'do-not-copy' });
  assert.deepEqual(outcome.blockers, []);
  assert.equal(outcome.history.idempotencyKey, paid.payment_id.toLowerCase());
  assert.equal(outcome.history.basePrice, '30.05');
  assert.equal(outcome.history.finalPrice, '20.02');
  assert.equal(outcome.history.currency, 'RUB');
  assert.equal(outcome.history.v1Status, 'PAID');
  assert.equal(outcome.history.fulfillmentCompletedAt, paid.fulfillment_completed_at);
  assert.equal('paidAt' in outcome.history, false);
  assert.doesNotMatch(JSON.stringify(outcome), /do-not-copy/);
});

test('refuses lossy decimal or invalid timestamp/enum without including input in report', () => {
  for (const amount of [20.02, '-1', '2.001', '1e3', '100000000', '20.02\n']) {
    assert.equal(projectPayments([{ ...paid, final_price_text: amount }]).report.blockers['amount-not-exactly-representable'], 1);
  }
  assert.equal(projectPayments([{ ...paid, fulfillment_completed_at: '2026-02-30T00:00:00Z' }]).report.blockers['invalid-fulfillment-timestamp'], 1);
  assert.equal(projectPayments([{ ...paid, status: 'ALIEN' }]).report.blockers['invalid-payment-state'], 1);
});

test('blocks gifts, in-flight payments, late settlements, reversals and unresolved provisioning', () => {
  const cases = [
    [{ purchase_type: 'GIFT' }, 'gift-needs-fork-state'],
    [{ status: 'PENDING', fulfillment_status: 'NOT_STARTED', fulfillment_completed_at: null }, 'payment-still-pending'],
    [{ status: 'CANCELED', fulfillment_status: 'NOT_STARTED', cancellation_reason: 'LOCAL_TIMEOUT', fulfillment_completed_at: null }, 'late-provider-payment-possible'],
    [{ status: 'REFUNDED' }, 'refund-needs-provider-reconciliation'],
    [{ fulfillment_status: 'PROCESSING', fulfillment_completed_at: null }, 'fulfillment-unresolved'],
  ];
  for (const [patch, blocker] of cases) {
    const result = projectPayments([paid, { ...paid, ...patch, id: 8 }]);
    assert.equal(result.result, 'blocked');
    assert.equal(result.report.blockers[blocker], 1);
    assert.equal(result.report.blockers['duplicate-payment-uuid'], 1);
    assert.equal('history' in result, false);
    assert.doesNotMatch(JSON.stringify(result), /753dce32/i);
  }
});

test('is deterministic on reordered input and refuses repeated legacy IDs', () => {
  const second = { ...paid, id: 3, payment_id: 'dfa10ab9-8565-4ec8-9ea4-c254c21ed572', final_price_text: '99999999.99' };
  assert.deepEqual(projectPayments([paid, second]), projectPayments([second, paid]));
  assert.deepEqual(projectPayments([paid, second]).history.map(({ legacyId }) => legacyId), [3, 7]);
  const conflict = projectPayments([paid, { ...second, id: paid.id }]);
  assert.equal(conflict.report.blockers['duplicate-source-id'], 1);
  assert.equal('history' in conflict, false);
});
