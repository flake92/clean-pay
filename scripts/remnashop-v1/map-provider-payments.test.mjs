import assert from 'node:assert/strict';
import test from 'node:test';
import { mapProviderPayments } from './map-provider-payments.mjs';

const source = {
  id: 7, user_id: 12, is_test: true,
  payment_id: '753dce32-538f-4a0c-a418-6af2ea50e067',
  status: 'COMPLETED', fulfillment_status: 'SUCCEEDED',
  fulfillment_completed_at: '2026-12-11T08:45:04.123456Z',
  cancellation_reason: null, purchase_type: 'RENEW',
  gateway_type: 'TELEGRAM_STARS', currency: 'XTR',
  base_price_text: '30', final_price_text: '20',
};
const provider = {
  legacyPaymentUuid: source.payment_id, gateway: 'TELEGRAM_STARS', test: true,
  currency: 'XTR', grossAmount: '20.00', status: 'PAID', providerPaymentId: 'fixture-charge-1',
};
const secondUuid = 'dfa10ab9-8565-4ec8-9ea4-c254c21ed572';

test('sets source-proven YooKassa ID but does not confuse Telegram invoice UUID and charge ID', () => {
  const yookassa = mapProviderPayments([{ ...source, gateway_type: 'YOOKASSA', currency: 'RUB' }], []);
  assert.equal(yookassa.result, 'mapping-check-only');
  assert.equal(yookassa.mappings[0].externalPaymentId, source.payment_id);
  assert.equal(yookassa.mappings[0].source, 'yookassa-source-identity');
  const stars = mapProviderPayments([source], []);
  assert.equal(stars.report.blockers['missing-external-id-evidence'], 1);
  assert.equal('mappings' in stars, false);
});

test('joins a provider statement by UUID and verifies currency, gross, mode and status', () => {
  const audit = mapProviderPayments([source], [provider]);
  assert.equal(audit.mappings[0].externalPaymentId, 'fixture-charge-1');
  for (const patch of [{ grossAmount: '20.01' }, { test: false }, { currency: 'RUB' }, { status: 'REFUNDED' }]) {
    const bad = mapProviderPayments([source], [{ ...provider, ...patch }]);
    assert.equal(bad.result, 'blocked');
    assert.equal(bad.report.blockers['provider-evidence-mismatch'], 1);
    assert.doesNotMatch(JSON.stringify(bad), /fixture-charge|753dce32/);
  }
});

test('requires matching full refund evidence, and refuses a refund on a paid-only row', () => {
  const refunded = { ...source, status: 'REFUNDED' };
  const evidence = {
    ...provider, status: 'REFUNDED', refundedAmount: '20.00', refundReference: 'fixture-refund-1',
  };
  assert.equal(mapProviderPayments([refunded], [evidence]).result, 'mapping-check-only');
  for (const patch of [{ refundedAmount: '15.00' }, { refundReference: provider.providerPaymentId }]) {
    assert.equal(mapProviderPayments([refunded], [{ ...evidence, ...patch }]).report.blockers['refund-needs-provider-reconciliation'], 1);
  }
  assert.equal(mapProviderPayments([source], [{ ...evidence, status: 'PAID' }]).report.blockers['unexpected-refund-evidence'], 1);
});

test('rejects duplicate external IDs across modes and unmatched evidence', () => {
  const other = { ...source, id: 8, payment_id: secondUuid, is_test: false };
  const bad = mapProviderPayments([source, other], [provider, { ...provider, legacyPaymentUuid: secondUuid, test: false }]);
  assert.equal(bad.report.blockers['duplicate-target-external-id'], 1);
  assert.equal(mapProviderPayments([source], [{ ...provider, legacyPaymentUuid: secondUuid }]).report.blockers['unmatched-provider-evidence'], 1);
});
