import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { rehearseOwnerLinks } from './rehearse-owner-links.mjs';

const payment = 'd359cfe0-2c5e-47fb-9cca-1112fa8de854';
const entitlementEvidence = [{ id: 77107, payment_id: payment,
  target_subscription_id: 55302, fulfilled_subscription_id: 55301 }];
async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE SCHEMA legacy;
    CREATE TABLE legacy.alembic_version(version_num varchar(32));
    CREATE TABLE public.alembic_version(version_num varchar(32));
    INSERT INTO legacy.alembic_version VALUES ('0064');
    INSERT INTO public.alembic_version VALUES ('1058');
    CREATE TABLE legacy.users(id int, merged_into_user_id int, current_subscription_id int, private_value text);
    CREATE TABLE public.users(id int, private_value text);
    CREATE TYPE legacy.subscription_status AS ENUM ('ACTIVE','LIMITED','EXPIRED','DISABLED','DELETED');
    CREATE TYPE public.subscription_status AS ENUM ('ACTIVE','LIMITED','EXPIRED','DISABLED','DELETED');
    CREATE TABLE legacy.subscriptions(id int, user_id int, status legacy.subscription_status);
    CREATE TABLE public.subscriptions(id int, user_id int, status public.subscription_status);
    CREATE TABLE legacy.transactions(id int, user_id int, payment_id uuid);
    CREATE TABLE public.transactions(id int, user_id int, idempotency_key varchar(36),
      target_subscription_id int, fulfilled_subscription_id int);
    CREATE TABLE legacy.referrals(id int, referrer_id int, referred_id int);
    CREATE TABLE public.referrals(LIKE legacy.referrals);
    INSERT INTO legacy.users VALUES
      (33201,33202,NULL,'private-fixture-a'), (33202,33203,NULL,'private-fixture-b'),
      (33203,NULL,55301,'private-fixture-c'), (33204,NULL,NULL,'private-fixture-d');
    INSERT INTO public.users VALUES (33201,'private-target-a'),(33203,'private-target-c'),(33204,'private-target-d');
    INSERT INTO legacy.subscriptions VALUES (55301,33201,'ACTIVE'),(55302,33201,'ACTIVE');
    INSERT INTO public.subscriptions VALUES (55301,33203,'LIMITED'),(55302,33201,'DELETED');
    INSERT INTO legacy.transactions VALUES (77107,33201,'${payment}');
    INSERT INTO public.transactions VALUES (77107,33201,'${payment}',55302,55301);
    INSERT INTO legacy.referrals VALUES (88208,33201,33204);
    INSERT INTO public.referrals VALUES (88208,33203,33204);
  `);
  return db;
}

test('rehearses canonical current rights, legacy history and referrals in one read-only snapshot', async t => {
  const db = await fixture(t);
  const calls = [];
  const outcome = await rehearseOwnerLinks({ async query(sql, params) {
    calls.push(sql.trim());
    if (sql.trim() === 'SET LOCAL row_security = off') {
      assert.equal((await db.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'on');
    }
    return db.query(sql, params);
  } }, { entitlementEvidence });
  assert.deepEqual(outcome, { result: 'owner-link-parity-only', counts: {
    currentSubscriptions: 1, historicalSubscriptions: 1, historicalPayments: 1, referralLinks: 1,
    paymentLinksWithEvidence: 1, paymentsWithoutLinkEvidence: 0,
  }, blockers: {} });
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.equal(calls.filter(s => s.startsWith('BEGIN')).length, 1);
  assert.doesNotMatch(JSON.stringify(outcome), /3320|5530|77107|88208|private-/);
  assert.equal((await db.query('SELECT user_id FROM public.transactions')).rows[0].user_id, 33201);
});

test('rejects reassigned historical payments, reactivated old subscriptions and invalid target referrals', async t => {
  const db = await fixture(t);
  await db.exec(`
    UPDATE public.transactions SET user_id=33203, fulfilled_subscription_id=NULL;
    UPDATE public.subscriptions SET status='ACTIVE' WHERE id=55302;
    UPDATE public.referrals SET referrer_id=33201;
    INSERT INTO public.subscriptions VALUES (55303,33203,'ACTIVE');
  `);
  const result = await rehearseOwnerLinks(db, { entitlementEvidence });
  assert.equal(result.stage, 'target');
  assert.deepEqual(result.blockers, {
    'target-subscription-archive-mismatch': 1, 'unexpected-target-subscription': 1,
    'target-payment-historical-owner-mismatch': 1, 'target-payment-subscription-link-mismatch': 1,
    'target-referral-owner-mismatch': 1,
  });
});

test('blocks alias pointers, cross-family payment linkage, and same-family referrals', async t => {
  const db = await fixture(t);
  await db.exec(`
    UPDATE legacy.users SET current_subscription_id=55302 WHERE id=33201;
    UPDATE legacy.subscriptions SET user_id=33204 WHERE id=55302;
    UPDATE legacy.referrals SET referred_id=33202;
  `);
  const result = await rehearseOwnerLinks(db, { entitlementEvidence });
  assert.equal(result.stage, 'source');
  assert.deepEqual(result.blockers, {
    'alias-has-current-pointer': 1, 'payment-subscription-outside-owner-family': 1, 'projected-referral-self-link': 1,
  });
});

test('blocks cycles and duplicate referred families after canonicalization', async t => {
  const db = await fixture(t);
  await db.exec(`
    INSERT INTO legacy.referrals VALUES (88209,33204,33202), (88210,33202,33204);
  `);
  const result = await rehearseOwnerLinks(db);
  assert.deepEqual(result.blockers, { 'projected-referral-duplicate-recipient': 1, 'projected-referral-cycle': 1 });
});

test('refuses another head or partial capped table', async t => {
  const db = await fixture(t);
  assert.deepEqual(await rehearseOwnerLinks(db, { maxRows: 3 }), {
    result: 'blocked', stage: 'source', blockers: { 'staging-row-cap-exceeded:users': 1 },
  });
  await db.exec("UPDATE public.alembic_version SET version_num='1057'");
  assert.deepEqual(await rehearseOwnerLinks(db), {
    result: 'blocked', stage: 'target', blockers: { 'unexpected-staging-revision': 1 },
  });
});

test('does not infer 1058 payment entitlement from a 0064 current pointer', async t => {
  const db = await fixture(t);
  assert.deepEqual((await rehearseOwnerLinks(db)).blockers, { 'target-payment-subscription-link-unverified': 1 });
  await db.exec('UPDATE public.transactions SET target_subscription_id=NULL, fulfilled_subscription_id=NULL');
  const ownershipOnly = await rehearseOwnerLinks(db);
  assert.equal(ownershipOnly.result, 'owner-link-parity-only');
  assert.equal(ownershipOnly.counts.paymentLinksWithEvidence, 0);
  assert.equal(ownershipOnly.counts.paymentsWithoutLinkEvidence, 1);
});

test('rejects a target payment key or link evidence bound to a different source payment', async t => {
  const db = await fixture(t);
  const wrong = '84197b22-644b-4912-9f35-1a1b297b2f6d';
  assert.deepEqual((await rehearseOwnerLinks(db, {
    entitlementEvidence: [{ ...entitlementEvidence[0], payment_id: wrong }],
  })).blockers, { 'entitlement-evidence-payment-mismatch': 1 });
  await db.query('UPDATE public.transactions SET idempotency_key=$1', [wrong]);
  assert.deepEqual((await rehearseOwnerLinks(db, { entitlementEvidence })).blockers, { 'target-payment-idempotency-key-mismatch': 1 });
});

test('CLI rejects a missing staging flag without opening a connection', () => {
  const file = fileURLToPath(new URL('./rehearse-owner-links.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [file], {
    encoding: 'utf8', env: { ...process.env, PGHOST: '192.0.2.1', PGDATABASE: 'fixture', PGUSER: 'fixture' },
  });
  assert.equal(result.stdout, '');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--stopped-staging-copy/);
});
