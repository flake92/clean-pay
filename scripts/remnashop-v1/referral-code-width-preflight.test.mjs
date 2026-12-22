import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const psql = await readFile(new URL('./referral-code-width-preflight.sql', import.meta.url), 'utf8');
// Remove only the psql client directive. Execute the otherwise exact SQL.
const sql = psql.replace(/^\\set ON_ERROR_STOP on\r?\n/m, '');

async function setup(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec([
    'CREATE SCHEMA legacy;',
    'CREATE TABLE legacy.alembic_version(version_num text);',
    'CREATE TABLE public.alembic_version(version_num text);',
    "INSERT INTO legacy.alembic_version VALUES ('0064');",
    "INSERT INTO public.alembic_version VALUES ('1058');",
    'CREATE TABLE legacy.users(id int, referral_code varchar(64) NOT NULL, merged_into_user_id int);',
    'CREATE TABLE public.users(id int, referral_code varchar(16));',
  ].join('\n'));
  return db;
}

async function diagnose(db) {
  const results = await db.exec(sql);
  return results.flatMap(({ rows }) => rows).find((row) => row.referral_code_width_preflight)
    .referral_code_width_preflight;
}

test('oversize canonical codes block without exposing codes or writing target data', async (t) => {
  const db = await setup(t);
  await db.exec("INSERT INTO legacy.users VALUES (1,'synthetic-code-17',NULL),(2,repeat('s',16),NULL),(3,repeat('m',30),1)");
  const result = await diagnose(db);
  assert.deepEqual(result, {
    result: 'blocked', source_column_limit: 64, target_column_limit: 16,
    source_accounts: 3, live_codes_too_long: 1, merged_codes_too_long: 1, longest_live_code: 17,
  });
  assert.doesNotMatch(JSON.stringify(result), /synthetic-code|mmmm|ssss/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM public.users')).rows[0].n, 0);
});

test('16 characters are accepted for width only; historical alias is reported separately', async (t) => {
  const db = await setup(t);
  await db.exec("INSERT INTO legacy.users VALUES (1,repeat('я',16),NULL),(2,repeat('a',64),1)");
  const result = await diagnose(db);
  assert.equal(result.result, 'width-compatible-only');
  assert.equal(result.longest_live_code, 16);
  assert.equal(result.live_codes_too_long, 0);
  assert.equal(result.merged_codes_too_long, 1);
});

test('unexpected revision or unbounded referral-code type fails before inspection', async (t) => {
  const db = await setup(t);
  await db.exec("UPDATE public.alembic_version SET version_num='1069'");
  await assert.rejects(diagnose(db), /exact paired staging revisions/);
  await db.exec("ROLLBACK; UPDATE public.alembic_version SET version_num='1058'; ALTER TABLE public.users ALTER COLUMN referral_code TYPE text");
  await assert.rejects(diagnose(db), /unsupported referral-code column definitions/);
  await db.exec('ROLLBACK');
});

test('larger inputs do not return a partial width result', async (t) => {
  const db = await setup(t);
  await db.exec("INSERT INTO legacy.users SELECT i, 'x', NULL FROM generate_series(1,100001) AS i");
  assert.deepEqual(await diagnose(db), { result: 'blocked', reason: 'row-cap-exceeded' });
});
