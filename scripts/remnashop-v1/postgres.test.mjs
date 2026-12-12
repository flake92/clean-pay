import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { inspect } from './preflight.mjs';
import { reconcile } from './reconcile.mjs';

test('embedded PostgreSQL: inspection and staging reconciliation', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
  CREATE TABLE alembic_version(version_num text); INSERT INTO alembic_version VALUES ('0064');
  CREATE TABLE users(id integer, email text, telegram_id bigint, password_hash text, merged_into_user_id integer);
  INSERT INTO users VALUES (1, 'fixture@example.test', NULL, 'fixture-secret', NULL);
  CREATE TABLE subscriptions(id integer, user_id integer, expire_at timestamptz, status text);
  CREATE TABLE payment_gateways(id integer);
  CREATE TABLE transactions(id integer, user_id integer, payment_id uuid, status text,
      fulfillment_status text, purchase_type text, pricing jsonb, currency text, gateway_type text, is_test bool);
  INSERT INTO transactions VALUES
   (1,1,'00000000-0000-0000-0000-000000000001','PENDING','NOT_STARTED','GIFT','{"final_amount":999}','USD','TEST',false),
   (2,1,'00000000-0000-0000-0000-000000000002','COMPLETED','PROCESSING','NEW','{"final_amount":100}','USD','TEST',false);
  CREATE TABLE payment_operations(status text); INSERT INTO payment_operations VALUES ('UNKNOWN');
  `);
  const before = await inspect(db);
  assert.equal(before.source, 'clean-pay-fork');
  assert.equal(before.inventory.users, '1');
  assert.deepEqual(before.blockers, ['clean-pay-fork','pendingTransactions','unresolvedPaymentOperations','paidButNotFulfilled']);
  assert.equal(before.exceptions.giftTransactions,'1');
  assert.equal(before.exceptions.usersWithPasswords,'1');
  assert.doesNotMatch(JSON.stringify(before),/fixture@example|fixture-secret/);
  await assert.rejects(inspect({ query(sql, params) {
    return db.query(sql.startsWith('SELECT to_regnamespace') ? 'DELETE FROM public.users' : sql, params);
  }}), {code:'25006'});
  assert.equal((await db.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 1);
  await db.exec(`
  CREATE SCHEMA legacy;
  ALTER TABLE users SET SCHEMA legacy;
  ALTER TABLE subscriptions SET SCHEMA legacy;
  ALTER TABLE transactions SET SCHEMA legacy;
  CREATE TABLE users AS SELECT id, email, telegram_id FROM legacy.users;
  CREATE TABLE subscriptions AS TABLE legacy.subscriptions;
  CREATE TABLE transactions AS SELECT id,user_id,payment_id::text AS idempotency_key,
   CASE status WHEN 'COMPLETED' THEN 'PAID' ELSE status END AS status, currency,
   (pricing->>'final_amount')::numeric AS final_price, gateway_type, purchase_type, is_test
   FROM legacy.transactions;
  UPDATE alembic_version SET version_num='1058';
  `);
  const good = await reconcile(db);
  assert.equal(good.result,'core-parity-only');
  await db.exec('UPDATE transactions SET final_price=99 WHERE id=2; DELETE FROM users WHERE id=1;');
  const bad = await reconcile(db);
  assert.deepEqual(bad.blockers,['users','transactions']);
  assert.equal(bad.comparison.transactions.changed, '1');
  assert.equal(bad.comparison.users.missing, '1');
});
