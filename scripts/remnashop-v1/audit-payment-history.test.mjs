import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { auditPaymentHistory } from './audit-payment-history.mjs';

test('audits restored 0064 history without exposing private values', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE alembic_version(version_num text NOT NULL);
    INSERT INTO alembic_version VALUES ('0064');
    CREATE TABLE transactions(
      id int PRIMARY KEY, user_id int NOT NULL, payment_id uuid NOT NULL UNIQUE,
      status text NOT NULL, fulfillment_status text NOT NULL, purchase_type text NOT NULL,
      fulfillment_completed_at timestamptz, cancellation_reason text,
      is_test bool NOT NULL, pricing jsonb NOT NULL, currency text NOT NULL, gateway_type text NOT NULL
    );
    INSERT INTO transactions VALUES
      (1, 99, '3c93a90c-0794-4545-923a-c621095d85eb', 'COMPLETED','SUCCEEDED','RENEW',
        '2026-12-11T03:59:06.123456+03:00',NULL,true,'{"original_amount":900.00,"final_amount":"12.0100"}','RUB','YOOKASSA');
  `);
  let projected;
  const instrument = { async query(sql, values) {
    const response = await db.query(sql, values);
    if (sql.includes('ORDER BY id')) projected = response.rows;
    return response;
  } };
  const good = await auditPaymentHistory(instrument);
  assert.deepEqual(good, { result: 'projection-check-only', report: { inputCount: 1, blockers: {} } });
  assert.equal(projected[0].fulfillment_completed_at, '2026-12-11T00:59:06.123456Z');
  assert.equal(projected[0].final_price_text, '12.0100');
  assert.doesNotMatch(JSON.stringify(good), /3c93a90c|YOOKASSA|12\.01|99/);

  await db.exec(`
    INSERT INTO transactions VALUES
      (2, 99, 'a98f416f-331c-499b-bfc0-273d7e8254cb', 'PENDING','NOT_STARTED','GIFT',
        NULL,NULL,true,'{"original_amount":10,"final_amount":10}','RUB','YOOKASSA');
  `);
  assert.deepEqual((await auditPaymentHistory(db, { maxRows: 1 })).report.blockers, { 'staging-row-cap-exceeded': 1 });
  assert.deepEqual((await auditPaymentHistory(db)).report.blockers, {
    'gift-needs-fork-state': 1, 'payment-still-pending': 1,
  });
  await db.exec("UPDATE alembic_version SET version_num='1058'");
  assert.deepEqual((await auditPaymentHistory(db)).report.blockers, { 'expected-fork-revision-0064': 1 });
});

test('CLI without explicit restored staging copy flag refuses to connect', () => {
  const file = fileURLToPath(new URL('./audit-payment-history.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [file], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--staging-copy/);
  assert.equal(run.stdout, '');
});
