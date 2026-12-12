import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { rehearseReferralInsert } from './rehearse-referral-insert.mjs';

const payment = '978d2690-32b9-4add-ac27-55d87b9dbe01';
async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE SCHEMA legacy;
    CREATE TABLE legacy.alembic_version(version_num varchar(32));
    CREATE TABLE public.alembic_version(version_num varchar(32));
    INSERT INTO legacy.alembic_version VALUES ('0064');
    INSERT INTO public.alembic_version VALUES ('1058');
    CREATE TABLE legacy.users(id int, merged_into_user_id int);
    CREATE TABLE public.users(id int PRIMARY KEY, points numeric NOT NULL);
    CREATE TYPE legacy.referral_level AS ENUM ('FIRST','SECOND');
    CREATE TYPE public.referral_reward_type AS ENUM ('POINTS','EXTRA_DAYS');
    CREATE TABLE legacy.referrals(id int, referrer_id int, referred_id int, level legacy.referral_level,
      created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
    CREATE TABLE public.referrals(id serial PRIMARY KEY, referrer_id int REFERENCES public.users(id),
      referred_id int NOT NULL UNIQUE REFERENCES public.users(id), level smallint NOT NULL,
      created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
    CREATE TABLE legacy.transactions(id int PRIMARY KEY, payment_id uuid, status text NOT NULL);
    CREATE TABLE public.transactions(id int PRIMARY KEY, idempotency_key varchar(36), status text NOT NULL);
    CREATE TABLE public.subscriptions(id int PRIMARY KEY, duration int NOT NULL);
    CREATE TABLE legacy.referral_rewards(id int PRIMARY KEY, user_id int, referral_id int, amount int,
      type text, state text, is_issued boolean, source_transaction_id int, origin_referral_id int,
      target_subscription_id int, level legacy.referral_level, refund_detected_at timestamptz,
      issued_at timestamptz, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
    CREATE TABLE public.referral_rewards(id serial PRIMARY KEY, referrer_id int REFERENCES public.users(id),
      referral_id int REFERENCES public.referrals(id), subscription_id int REFERENCES public.subscriptions(id),
      payment_key varchar(36), type public.referral_reward_type, amount numeric(12,0),
      created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, reversed_at timestamptz,
      UNIQUE(payment_key, referral_id));
    INSERT INTO legacy.users VALUES (53401,53402),(53402,NULL),(53403,NULL);
    INSERT INTO public.users VALUES (53401,5),(53402,8),(53403,0);
    INSERT INTO legacy.referrals VALUES
      (37103,53401,53403,'FIRST','2026-07-12T10:11:12.123456Z','2026-07-12T10:11:12.123457Z');
    INSERT INTO legacy.transactions VALUES (26201,'${payment}','COMPLETED');
    INSERT INTO public.transactions VALUES (26201,'${payment}','PAID');
    INSERT INTO public.subscriptions VALUES (21901,30);
    INSERT INTO legacy.referral_rewards VALUES (81801,53401,37103,1234567,'POINTS','ISSUED',true,26201,37103,21901,'FIRST',NULL,
      '2026-07-12T10:11:12.123457Z','2026-07-12T10:11:12.123456Z','2026-07-12T10:11:12.123457Z');
  `);
  return db;
}

async function assertClean(db) {
  assert.deepEqual((await db.query('SELECT id FROM public.referrals')).rows, []);
  assert.deepEqual((await db.query('SELECT id FROM public.referral_rewards')).rows, []);
  assert.deepEqual((await db.query("SELECT to_regclass('pg_temp.cleanpay_referral_provenance')::text AS name")).rows, [{ name: null }]);
  assert.equal((await db.query('SELECT points::int FROM public.users WHERE id=53402')).rows[0].points, 8);
  assert.equal((await db.query('SELECT duration FROM public.subscriptions WHERE id=21901')).rows[0].duration, 30);
  assert.equal((await db.query('SELECT is_called FROM public.referral_rewards_id_seq')).rows[0].is_called, false);
}

test('round-trips edge, historical reward and exact provenance within one rolled-back transaction', async t => {
  const db = await fixture(t);
  const calls = [];
  let archive, ledger, links;
  const outcome = await rehearseReferralInsert({ async query(sql, params) {
    calls.push(sql.trim());
    const res = await db.query(sql, params);
    if (sql.trim().startsWith('INSERT INTO pg_temp.cleanpay_referral_provenance')) {
      archive = (await db.query(`SELECT source_transaction_id, to_char(issued_at, 'US') AS microseconds
        FROM pg_temp.cleanpay_referral_provenance`)).rows[0];
      ledger = (await db.query('SELECT payment_key, referrer_id, amount::text FROM public.referral_rewards')).rows[0];
      links = (await db.query('SELECT referrer_id FROM public.referrals')).rows[0];
    }
    return res;
  } }, { includeIssuedHistory: true });
  assert.deepEqual(outcome, { result: 'referral-and-reward-rehearsed-and-rolled-back',
    referralCount: 1, rewardCount: 1, provenanceCount: 1, blockers: {} });
  assert.deepEqual(archive, { source_transaction_id: 26201, microseconds: '123457' });
  assert.deepEqual(links, { referrer_id: 53402 });
  assert.deepEqual(ledger, { payment_key: payment, referrer_id: 53401, amount: '1234567' });
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.equal(calls.filter(s => s.startsWith('BEGIN')).length, 1);
  assert.doesNotMatch(JSON.stringify(outcome), /978d2690|81801|1234567/);
  await assertClean(db);
});

test('blocks unissued history and mismatched payment evidence before any insert', async t => {
  const db = await fixture(t);
  let writes = 0;
  const c = { async query(sql, params) {
    if (sql.trim().startsWith('INSERT')) writes++;
    return db.query(sql, params);
  } };
  await db.exec("UPDATE legacy.referral_rewards SET is_issued=false,state='MANUAL_REQUIRED'");
  assert.equal((await rehearseReferralInsert(c, { includeIssuedHistory: true })).blockers['reward-state-needs-disposition'], 1);
  await db.exec("UPDATE legacy.referral_rewards SET is_issued=true,state='ISSUED'; UPDATE public.transactions SET status='REFUNDED'");
  assert.equal((await rehearseReferralInsert(c, { includeIssuedHistory: true })).blockers['reward-payment-link-unverified'], 1);
  assert.equal(writes, 0);
  await assertClean(db);
});

test('rejects hostile write hooks on the reward table before any write', async t => {
  const db = await fixture(t);
  await db.exec(`
    CREATE FUNCTION public.nope() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'user-trigger'; END; $$;
    CREATE TRIGGER reward_trigger BEFORE INSERT ON public.referral_rewards
    FOR EACH ROW EXECUTE FUNCTION public.nope();
  `);
  assert.equal((await rehearseReferralInsert(db, { includeIssuedHistory: true })).blockers['unexpected-referral-or-reward-write-hooks'], 1);
  await assertClean(db);
});

test('a late provenance failure rolls back both inserted app tables', async t => {
  const db = await fixture(t);
  let insertedReward = false;
  await assert.rejects(rehearseReferralInsert({ async query(sql, params) {
    if (sql.trim().startsWith('INSERT INTO pg_temp.cleanpay_referral_provenance')) throw new Error('injected-late-fixture-failure');
    const result = await db.query(sql, params);
    if (sql.trim().startsWith('INSERT INTO public.referral_rewards')) insertedReward = true;
    return result;
  } }, { includeIssuedHistory: true }), /injected-late-fixture-failure/);
  assert.equal(insertedReward, true);
  await assertClean(db);
});
