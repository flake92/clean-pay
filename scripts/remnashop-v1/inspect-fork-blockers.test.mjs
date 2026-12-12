import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { inspectForkBlockers } from './inspect-fork-blockers.mjs';

// Minimal schemas with authentic types for fields used by the report. Not a migration fixture.
const ddl = `
  CREATE TABLE public.alembic_version(version_num varchar(32));
  INSERT INTO public.alembic_version VALUES ('0064');
  CREATE TYPE public.transaction_status AS ENUM ('PENDING','COMPLETED','REFUNDED');
  CREATE TYPE public.transaction_fulfillment_status AS ENUM ('NOT_STARTED','SUCCEEDED','MANUAL_REQUIRED');
  CREATE TYPE public.purchase_type AS ENUM ('RENEW','GIFT');
  CREATE TYPE public.referral_reward_state AS ENUM ('ISSUED','MANUAL_REQUIRED','SUPERSEDED');
  CREATE TABLE public.users(merged_into_user_id integer,password_reset_expires_at timestamptz,
    subscription_expiration_email_enabled boolean,email_service_notifications_enabled boolean,
    email_news_enabled boolean, private_note text);
  CREATE TABLE public.transactions(status transaction_status, fulfillment_status transaction_fulfillment_status,
    fulfillment_completed_at timestamptz,purchase_type purchase_type,gift_anonymous boolean);
  CREATE TABLE public.payment_operations(status varchar(16), transaction_id integer);
  CREATE TABLE public.user_merge_audit(private_note text);
  CREATE TABLE public.payment_webhook_events(private_note text);
  CREATE TABLE public.payment_runtime_control(id int);
  CREATE TABLE public.referral_rewards(state referral_reward_state,is_issued boolean);
  CREATE TABLE public.referral_reward_resolutions(id int);
  CREATE TABLE public.referral_reward_backfill_audits(id int);
  CREATE TABLE public.subscription_email_reminders(state varchar(24));
  CREATE TABLE public.web_push_subscriptions(private_note text);
  CREATE TABLE public.notification_deliveries(state varchar(24));
  CREATE TABLE public.notification_feed_items(id int);
  CREATE TABLE public.promocodes(gift_payment_id uuid,gift_buyer_id int,gift_anonymous boolean);
  CREATE TABLE public.payment_gateways(web_only boolean);
`;
async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(ddl);
  return db;
}

test('empty source can only pass this one read-only inventory', async t => {
  const db = await fixture(t);
  const calls = [];
  const output = await inspectForkBlockers({ async query(sql, params) {
    calls.push(sql.trim());
    if (sql.trim() === 'SET LOCAL row_security = off') {
      const row = (await db.query('SHOW transaction_read_only')).rows[0];
      assert.equal(row.transaction_read_only, 'on');
    }
    return db.query(sql, params);
  } });
  assert.equal(output.result, 'no-blockers-in-this-check-only');
  assert.equal(output.revision, '0064');
  assert.deepEqual(output.blockers, []);
  assert.ok(Object.values(output.counts).every(v => v === '0'));
  assert.equal(calls.at(-1), 'ROLLBACK');
  await db.query('INSERT INTO public.payment_gateways VALUES (false)');
});

test('counts and flags each migration class without disclosing values', async t => {
  const db = await fixture(t);
  await db.exec(`
    INSERT INTO public.users VALUES (52713,'2030-01-02',true,false,true,'fixture-secret');
    INSERT INTO public.transactions VALUES
      ('PENDING','NOT_STARTED',NULL,'RENEW',false),
      ('COMPLETED','SUCCEEDED',NULL,'GIFT',true),
      ('COMPLETED','SUCCEEDED','2026-03-01','RENEW',false);
    INSERT INTO public.payment_operations VALUES ('SUCCEEDED',NULL), ('UNKNOWN',22), ('SUCCEEDED',2);
    INSERT INTO public.user_merge_audit VALUES ('fixture-audit');
    INSERT INTO public.payment_webhook_events VALUES ('fixture-webhook');
    INSERT INTO public.referral_rewards VALUES ('MANUAL_REQUIRED',false),('ISSUED',true);
    INSERT INTO public.subscription_email_reminders VALUES ('RETRY_WAITING'),('SENT');
    INSERT INTO public.web_push_subscriptions VALUES ('fixture-push');
    INSERT INTO public.notification_deliveries VALUES ('PROCESSING'),('CANCELED');
    INSERT INTO public.promocodes VALUES ('1fc9020b-893a-4a56-83bc-ec4e211acc58',NULL,true);
    INSERT INTO public.payment_gateways VALUES (true);
  `);
  const result = await inspectForkBlockers(db);
  assert.equal(result.result, 'blocked');
  assert.deepEqual(result.blockers, [
    'merge-mapping-required', 'credential-policy-required', 'payment-state-reconciliation-required',
    'referral-reconciliation-required', 'notification-policy-required', 'gift-policy-required',
    'web-only-gateway-policy-required',
  ]);
  assert.equal(result.counts.pendingTransactions, '1');
  assert.equal(result.counts.paymentsWithoutFulfillmentProof, '1');
  assert.equal(result.counts.unresolvedPaymentOperations, '2');
  assert.equal(result.counts.pendingReminderRows, '1');
  assert.equal(result.counts.pendingDeliveryRows, '1');
  assert.equal(result.counts.incompleteGiftCodeLinks, '1');
  assert.doesNotMatch(JSON.stringify(result), /fixture-|52713|2030|1fc9020b/);
});

test('refuses another revision, multiple heads, and a stranded legacy schema', async t => {
  const db = await fixture(t);
  await db.exec("UPDATE public.alembic_version SET version_num='1058'");
  assert.deepEqual((await inspectForkBlockers(db)).blockers, ['expected-fork-revision-0064']);
  await db.exec("INSERT INTO public.alembic_version VALUES ('0064')");
  assert.deepEqual((await inspectForkBlockers(db)).blockers, ['expected-fork-revision-0064']);
  await db.exec("DELETE FROM public.alembic_version WHERE version_num='1058'; CREATE SCHEMA legacy");
  assert.deepEqual((await inspectForkBlockers(db)).blockers, ['legacy-schema-already-present']);
});

test('fails closed on absent columns, mismatched types, and views masquerading as tables', async t => {
  const db = await fixture(t);
  await db.exec(`
    ALTER TABLE public.payment_gateways ALTER COLUMN web_only TYPE text USING web_only::text;
    ALTER TABLE public.users DROP COLUMN email_news_enabled;
    DROP TABLE public.user_merge_audit;
    CREATE VIEW public.user_merge_audit AS SELECT 1;
  `);
  const response = await inspectForkBlockers(db);
  assert.equal(response.result, 'blocked');
  assert.equal(response.counts, undefined);
  assert.deepEqual(response.blockers, [
    'expected-column:users.email_news_enabled', 'expected-table:user_merge_audit', 'expected-column:payment_gateways.web_only',
  ]);
});

test('cap overflow reports no truncated counts', async t => {
  const db = await fixture(t);
  await db.exec('INSERT INTO public.payment_gateways VALUES (true),(true)');
  assert.deepEqual(await inspectForkBlockers(db, { maxRows: 1 }), {
    result: 'blocked', blockers: ['row-cap-exceeded:payment_gateways'],
  });
});

test('read-only report rejects filtered accounts and cleans up the transaction', async t => {
  const db = await fixture(t);
  await db.exec(`
    CREATE ROLE audit_reader;
    GRANT USAGE ON SCHEMA public TO audit_reader;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO audit_reader;
    ALTER TABLE public.payment_gateways ENABLE ROW LEVEL SECURITY;
    CREATE POLICY hide_gateways ON public.payment_gateways FOR SELECT TO audit_reader USING (NOT web_only);
    SET ROLE audit_reader;
  `);
  await assert.rejects(inspectForkBlockers(db), /row-level security/);
  assert.equal((await db.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'off');
  await db.exec('RESET ROLE; INSERT INTO public.payment_gateways VALUES (true)');
});

test('CLI refuses implicit or unstopped scope before connecting', () => {
  const file = fileURLToPath(new URL('./inspect-fork-blockers.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [file], {
    encoding: 'utf8', env: { ...process.env, PGHOST: '192.0.2.1', PGDATABASE: 'fixture', PGUSER: 'fixture' },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--stopped-staging-copy/);
  assert.equal(run.stdout, '');
});
