import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { verifyRollbackSnapshot } from './verify-rollback-snapshot.mjs';

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec('CREATE SCHEMA baseline_0064');
  for (const schema of ['baseline_0064', 'public']) {
    await db.exec(`
      CREATE TABLE ${schema}.alembic_version(version_num varchar(32));
      INSERT INTO ${schema}.alembic_version VALUES ('0064');
      CREATE TABLE ${schema}.users(id int, merged_into_user_id int, current_subscription_id int,
        role text, is_blocked boolean, is_email_verified boolean, password_hash text);
      CREATE TABLE ${schema}.subscriptions(id int, user_id int, status text, expire_at timestamptz);
      CREATE TABLE ${schema}.transactions(id int,user_id int,payment_id uuid,gateway_type text,currency text,
        status text,purchase_type text,fulfillment_status text,fulfillment_started_at timestamptz,fulfillment_completed_at timestamptz,
        cancellation_reason varchar(32),gift_anonymous boolean,is_test boolean,pricing json);
      CREATE TABLE ${schema}.referrals(id int,referrer_id int,referred_id int);
      CREATE TABLE ${schema}.referral_rewards(id int,referral_id int,user_id int,type text,is_issued boolean,state text,source_transaction_id int);
      CREATE TABLE ${schema}.payment_operations(id int,user_id int,status varchar(16),transaction_id int,provider_key text);
      CREATE TABLE ${schema}.payment_webhook_events(id int,payment_id uuid,gateway_type text,status text,manual_required_at timestamptz);
      CREATE TABLE ${schema}.payment_gateways(id int,web_only boolean);
      CREATE TABLE ${schema}.promocodes(id int,code text,is_active boolean,reward_type text,reward int,
        plan_snapshot jsonb,availability text,expires_at timestamptz,max_activations int,is_reusable boolean,
        gift_payment_id uuid,gift_buyer_id int,gift_anonymous boolean);
      CREATE TABLE ${schema}.promocode_activations(id int,promocode_id int,user_id int,activated_at timestamptz);
      INSERT INTO ${schema}.promocodes VALUES
        (971,'private-redeemable-code-fixture',true,'SUBSCRIPTION',NULL,'{"duration":0}','ALL',NULL,1,false,
         'a9b65189-d6d2-4549-a0db-92e1a3fe1407',78701,true);
      INSERT INTO ${schema}.promocode_activations VALUES (981,971,78702,'2026-07-12T10:11:12.123456Z');
      INSERT INTO ${schema}.users VALUES (78701,NULL,77103,'USER',false,true,'fixture-password-digest');
      INSERT INTO ${schema}.subscriptions VALUES (77103,78701,'ACTIVE','2027-01-01Z');
      INSERT INTO ${schema}.transactions VALUES
        (78812,78701,'a9b65189-d6d2-4549-a0db-92e1a3fe1407','YOOKASSA','RUB','COMPLETED','RENEW',
        'SUCCEEDED','2026-07-12T10:11:11.120000Z','2026-07-12T10:11:12.123456Z',NULL,false,true,'{"final_amount":50.07}');
      INSERT INTO ${schema}.payment_operations VALUES (31454,78701,'SUCCEEDED',78812,'fixture-key');
      INSERT INTO ${schema}.payment_gateways VALUES (2,true);
    `);
  }
  return db;
}

test('reads before and restored snapshots in one read-only transaction and exposes counts only', async t => {
  const db = await fixture(t);
  const calls = [];
  const outcome = await verifyRollbackSnapshot({ async query(sql, params) {
    calls.push(sql.trim());
    if (sql.trim() === 'SET LOCAL row_security = off') {
      assert.equal((await db.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'on');
    }
    return db.query(sql, params);
  } });
  assert.equal(outcome.result, 'rollback-critical-projection-parity-only');
  assert.deepEqual(outcome.tables.transactions, { baseline: '1', restored: '1', missing: '0', extra: '0' });
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.doesNotMatch(calls.join('\n'), /password_hash|provider_key|\bcode\b/);
  assert.doesNotMatch(JSON.stringify(outcome), /a9b65189|78701|fixture|50\.07/);
});

test('same row count cannot conceal a changed microsecond, amount or owner data', async t => {
  const db = await fixture(t);
  await db.exec(`
    UPDATE public.transactions SET fulfillment_completed_at='2026-07-12T10:11:12.123457Z';
    UPDATE public.users SET is_blocked=true;
  `);
  const result = await verifyRollbackSnapshot(db);
  assert.deepEqual(result.blockers, ['rollback-data-diff:users','rollback-data-diff:transactions']);
  assert.deepEqual(result.tables.transactions, { baseline: '1', restored: '1', missing: '1', extra: '1' });
  await db.exec(`
    UPDATE public.transactions SET fulfillment_completed_at='2026-07-12T10:11:12.123456Z',
      pricing='{"final_amount":50.08}';
  `);
  assert.equal((await verifyRollbackSnapshot(db)).tables.transactions.extra, '1');
});

test('detects missing and duplicate rows rather than comparing just the set of IDs', async t => {
  const db = await fixture(t);
  await db.exec(`
    DELETE FROM public.payment_operations;
    INSERT INTO public.payment_gateways SELECT * FROM public.payment_gateways;
  `);
  const result = await verifyRollbackSnapshot(db);
  assert.equal(result.tables.payment_operations.missing, '1');
  assert.equal(result.tables.payment_gateways.extra, '1');
});

test('refuses another head or partial capped table without reporting false parity', async t => {
  const db = await fixture(t);
  await db.exec('INSERT INTO public.payment_gateways VALUES (3,false)');
  assert.deepEqual(await verifyRollbackSnapshot(db, { maxRows: 1 }), {
    result: 'blocked', blockers: ['rollback-row-cap-exceeded:payment_gateways'],
  });
  await db.exec("UPDATE public.alembic_version SET version_num='1058'");
  assert.deepEqual((await verifyRollbackSnapshot(db)).blockers, ['unexpected-rollback-revision:public']);
  await db.exec("UPDATE public.alembic_version SET version_num='0064'; ALTER TABLE public.users DROP COLUMN role");
  assert.deepEqual((await verifyRollbackSnapshot(db)).blockers, ['missing-or-mismatched-column:users.role']);
});

test('CLI refuses implicit restore scope before connecting', () => {
  const file = fileURLToPath(new URL('./verify-rollback-snapshot.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [file], {
    encoding: 'utf8', env: { ...process.env, PGHOST: '192.0.2.1', PGDATABASE: 'fixture', PGUSER: 'fixture' }, timeout: 2000,
  });
  assert.equal(result.stdout, '');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--stopped-rollback-copy/);
});

test("rollback catches gift ownership and claim drift without reading the raw code", async t => {
  const db = await fixture(t);
  await db.exec("UPDATE public.promocodes SET gift_buyer_id=78703, expires_at='2027-01-02Z'");
  await db.exec("UPDATE public.promocode_activations SET user_id=78703, activated_at='2026-07-12T10:11:12.123457Z'");
  const result = await verifyRollbackSnapshot(db);
  assert.deepEqual(result.blockers, ["rollback-data-diff:promocodes","rollback-data-diff:promocode_activations"]);
  for(const name of ["promocodes","promocode_activations"]){
    assert.deepEqual(result.tables[name],{baseline:"1",restored:"1",missing:"1",extra:"1"});
  }
  assert.doesNotMatch(JSON.stringify(result),/private-redeemable-code-fixture|78703/);
});