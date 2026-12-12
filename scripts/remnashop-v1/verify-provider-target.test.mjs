import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { mapProviderPayments } from './map-provider-payments.mjs';
import { verifyProviderTarget } from './verify-provider-target.mjs';

test('cross-checks payment mappings against target rows without publishing keys', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const uuid = '753dce32-538f-4a0c-a418-6af2ea50e067';
  const second = 'dfa10ab9-8565-4ec8-9ea4-c254c21ed572';
  const paid = {
    id: 7, user_id: 12, is_test: true, payment_id: uuid,
    status: 'COMPLETED', fulfillment_status: 'SUCCEEDED',
    fulfillment_completed_at: '2026-12-11T08:45:04.123456Z',
    cancellation_reason: null, purchase_type: 'RENEW', gateway_type: 'YOOKASSA',
    currency: 'RUB', base_price_text: '30', final_price_text: '20',
  };
  const mapped = mapProviderPayments([paid, { ...paid, id: 8, payment_id: second }], []);
  await db.exec(`
    CREATE TABLE alembic_version(version_num text NOT NULL);
    INSERT INTO alembic_version VALUES ('1058');
    CREATE TABLE transactions(id int PRIMARY KEY, idempotency_key text NOT NULL UNIQUE,
       gateway_type text, external_payment_id text, UNIQUE (gateway_type, external_payment_id));
    INSERT INTO transactions VALUES (7, '${uuid}', 'YOOKASSA', '${uuid}'),
      (8, '${second}', 'YOOKASSA', '${second}');
  `);
  const good = await verifyProviderTarget(db, mapped);
  assert.deepEqual(good, { result: 'provider-target-parity-only', expected: 2,
    counts: { missing: 0, gatewayMismatch: 0, externalIdMismatch: 0, externalIdCollision: 0 } });
  await db.exec(`DELETE FROM transactions WHERE id=8;
    UPDATE transactions SET gateway_type='WRONG', external_payment_id='wrong' WHERE id=7;
    INSERT INTO transactions VALUES (9, 'unrelated', 'YOOKASSA', '${uuid}');`);
  const bad = await verifyProviderTarget(db, mapped);
  assert.equal(bad.result, 'blocked');
  assert.deepEqual(bad.counts, { missing: 1, gatewayMismatch: 1, externalIdMismatch: 1, externalIdCollision: 1 });
  assert.doesNotMatch(JSON.stringify(bad), /753dce32|unrelated|WRONG/);
  await db.exec("UPDATE alembic_version SET version_num='0064'");
  assert.deepEqual((await verifyProviderTarget(db, mapped)).blockers, { 'unexpected-v1.1.1-target-revision': 1 });
});

test('never touches a target for blocked or duplicate source mapping', async () => {
  const db = { query() { throw new Error('unexpected database access'); } };
  assert.deepEqual((await verifyProviderTarget(db, { result: 'blocked' })).blockers, { 'source-mapping-not-verified': 1 });
  const m = { idempotencyKey: '753dce32-538f-4a0c-a418-6af2ea50e067', gateway: 'YOOKASSA', externalPaymentId: 'fixture' };
  const duplicate = { result: 'mapping-check-only', mappings: [m, m] };
  assert.deepEqual((await verifyProviderTarget(db, duplicate)).blockers, { 'duplicate-source-mapping': 1 });
});
