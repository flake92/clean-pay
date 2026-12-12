import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { planReferralRows, rehearseReferralInsert } from './rehearse-referral-insert.mjs';

const at = '2026-07-12T10:11:12.123456Z';
const newer = '2026-07-12T10:11:12.123457Z';
const uid = (id, merged_into_user_id = null) => ({ id, merged_into_user_id });
const edge = (id, referrer_id, referred_id, level = 'FIRST') => ({ id, referrer_id, referred_id, level, created_at: at, updated_at: newer });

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
    CREATE TABLE public.users(id int PRIMARY KEY);
    CREATE TYPE legacy.referral_level AS ENUM ('FIRST', 'SECOND');
    CREATE TABLE legacy.referrals(id int, referrer_id int, referred_id int, level legacy.referral_level,
      created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
    CREATE TABLE public.referrals(id serial PRIMARY KEY, referrer_id int REFERENCES public.users(id),
      referred_id int NOT NULL UNIQUE REFERENCES public.users(id), level smallint NOT NULL CHECK(level BETWEEN 1 AND 3),
      created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
    CREATE TABLE public.referral_rewards(id serial PRIMARY KEY, amount numeric);
    INSERT INTO legacy.users VALUES (61721,61722),(61722,NULL),(61723,NULL),(61724,NULL);
    INSERT INTO public.users VALUES (61722),(61723),(61724);
    INSERT INTO legacy.referrals VALUES
      (71821,61721,61723,'FIRST','${at}','${newer}'),
      (71822,61723,61724,'SECOND','${at}','${newer}');
  `);
  return db;
}

test('maps the pinned FIRST/SECOND enums and blocks invalid values, collapse and cycles', () => {
  const users = [uid(1,2),uid(2),uid(3)];
  const plan = planReferralRows(users, [edge(5,1,3,'SECOND')]);
  assert.deepEqual(plan.rows, [{ ...edge(5,2,3), level: 2 }]);
  assert.equal(planReferralRows(users, [edge(5,2,3,'UNKNOWN')]).report.blockers['invalid-referral-row'], 1);
  assert.equal(planReferralRows(users, [edge(5,1,2)]).report.blockers['referral-becomes-self-link'], 1);
  assert.equal(planReferralRows(users, [edge(5,1,3),edge(6,3,2)]).report.blockers['canonical-referral-cycle'], 1);
  assert.equal(planReferralRows(users, [edge(5,1,3),edge(6,2,3)]).report.blockers['duplicate-canonical-referral-recipient'], 1);
});

test('inserts exact rows inside the transaction, then rolls back both rows without touching sequence or rewards', async t => {
  const db = await fixture(t);
  const calls = [];
  let inside;
  const outcome = await rehearseReferralInsert({ async query(sql, params) {
    calls.push(sql.trim());
    const rows = await db.query(sql, params);
    if (sql.trim().startsWith('INSERT INTO public.referrals')) {
      inside = (await db.query('SELECT id, referrer_id, referred_id, level FROM public.referrals ORDER BY id')).rows;
    }
    return rows;
  } });
  assert.deepEqual(inside.map(row => Object.values(row)), [[71821,61722,61723,1],[71822,61723,61724,2]]);
  assert.deepEqual(outcome, { result: 'referral-insert-rehearsed-and-rolled-back', count: 2, blockers: {} });
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.equal(calls.some(s => s.startsWith('COMMIT')), false);
  assert.doesNotMatch(JSON.stringify(outcome), /6172|7182/);
  assert.deepEqual((await db.query('SELECT id FROM public.referrals')).rows, []);
  assert.deepEqual((await db.query('SELECT id FROM public.referral_rewards')).rows, []);
  assert.deepEqual((await db.query('SELECT last_value::int,is_called FROM public.referrals_id_seq')).rows, [
    { last_value: 1, is_called: false },
  ]);
});

test('recognizes identical restored target but never overwrites a partial or changed target', async t => {
  const db = await fixture(t);
  await db.exec(`
    INSERT INTO public.referrals SELECT id, CASE WHEN referrer_id=61721 THEN 61722 ELSE referrer_id END,
      referred_id, CASE WHEN level='FIRST' THEN 1 ELSE 2 END, created_at, updated_at FROM legacy.referrals;
  `);
  assert.equal((await rehearseReferralInsert(db)).result, 'referral-rows-already-match-only');
  await db.exec('UPDATE public.referrals SET level=3 WHERE id=71822');
  assert.deepEqual((await rehearseReferralInsert(db)).blockers, { 'referral-target-not-empty-or-identical': 1 });
  assert.equal((await db.query('SELECT level FROM public.referrals WHERE id=71822')).rows[0].level, 3);
});

test('rejects missing canonical targets, wrong head and user-defined target write hooks', async t => {
  const db = await fixture(t);
  await db.exec('DELETE FROM public.users WHERE id=61722');
  assert.deepEqual((await rehearseReferralInsert(db)).blockers, { 'missing-canonical-target-users': 1 });
  await db.exec("UPDATE public.alembic_version SET version_num='1057'");
  assert.deepEqual((await rehearseReferralInsert(db)).blockers, { 'unexpected-staging-revision': 1 });
  await db.exec(`
    UPDATE public.alembic_version SET version_num='1058';
    CREATE FUNCTION public.nope() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture-trigger'; END; $$;
    CREATE TRIGGER no_write BEFORE INSERT ON public.referrals FOR EACH ROW EXECUTE FUNCTION public.nope();
  `);
  assert.deepEqual((await rehearseReferralInsert(db)).blockers, { 'unexpected-referral-write-hooks': 1 });
});

test('target constraint failure leaves no rows and transaction remains usable', async t => {
  const db = await fixture(t);
  await db.exec('ALTER TABLE public.referrals ADD CONSTRAINT fixture_limit CHECK (level=1)');
  await assert.rejects(rehearseReferralInsert(db), /fixture_limit/);
  assert.deepEqual((await db.query('SELECT id FROM public.referrals')).rows, []);
  assert.equal((await db.query('SELECT count(*)::int AS users FROM public.users')).rows[0].users, 3);
});
