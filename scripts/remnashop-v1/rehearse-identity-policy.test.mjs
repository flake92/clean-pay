import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { rehearseIdentityPolicy } from './rehearse-identity-policy.mjs';

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE SCHEMA legacy;
    CREATE TABLE legacy.alembic_version(version_num varchar(32));
    CREATE TABLE public.alembic_version(version_num varchar(32));
    INSERT INTO legacy.alembic_version VALUES ('0064');
    INSERT INTO public.alembic_version VALUES ('1058');
    CREATE TABLE legacy.users(id int, merged_into_user_id int, role text, is_blocked boolean,
      email text, telegram_id bigint, is_email_verified boolean);
    CREATE TABLE public.users(id int, role text, is_blocked boolean, email text, email_canonical text,
      telegram_id bigint, password_hash text, login text, permission_grants jsonb, permission_revokes jsonb,
      ip_allowlist jsonb, is_review_account boolean NOT NULL DEFAULT false, deleted_at timestamptz);
    CREATE TABLE legacy.user_oauth_providers(user_id int, provider varchar(32), provider_id varchar(255));
    CREATE TABLE public.oauth_identities(user_id int, provider text, external_id varchar(255));
    INSERT INTO legacy.users VALUES (47123,NULL,'OWNER',false,'f.oo+origin@googlemail.com',9007199254740997,true),
      (47124,47123,'ADMIN',false,NULL,NULL,false);
    INSERT INTO public.users(id,role,is_blocked,email,email_canonical,telegram_id) VALUES
      (47123,'OWNER',false,'foo@gmail.com','foo@gmail.com',9007199254740997),
      (47124,'USER',true,NULL,NULL,NULL);
    INSERT INTO legacy.user_oauth_providers VALUES (47123,'google','private-oauth-fixture');
    INSERT INTO public.oauth_identities VALUES (47123,'GOOGLE','private-oauth-fixture');
  `);
  return db;
}

test('rehearses identities in one read-only snapshot with no raw OAuth ids in returned rows', async t => {
  const db = await fixture(t);
  const calls = [];
  const output = await rehearseIdentityPolicy({ async query(sql, params) {
    calls.push(sql.trim());
    if (sql.trim() === 'SET LOCAL row_security = off') {
      assert.equal((await db.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'on');
    }
    const result = await db.query(sql, params);
    for (const row of result.rows) {
      if ('externalId' in row) assert.match(row.externalId, /^[0-9a-f]{64}$/u);
      assert.equal(Object.hasOwn(row, 'password_hash'), false);
      assert.equal(Object.hasOwn(row, 'login'), false);
    }
    return result;
  } }, { approvedOwnerId: 47123 });
  assert.deepEqual(output, { result: 'identity-policy-only',
    counts: { sourceAccounts: 2, targetAccounts: 2, oauthLinks: 1 }, blockers: {} });
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.equal(calls.filter(s => s.startsWith('BEGIN')).length, 1);
  assert.doesNotMatch(JSON.stringify(output), /47123|private-oauth|gmail|9007199/);
});

test('rejects copied password and OAuth sign-in on an alias without exposing fixture keys', async t => {
  const db = await fixture(t);
  await db.exec(`
    UPDATE public.users SET password_hash='fixture-not-a-secret' WHERE id=47124;
    UPDATE public.oauth_identities SET user_id=47124;
  `);
  const result = await rehearseIdentityPolicy(db, { approvedOwnerId: 47123 });
  assert.deepEqual(result.blockers, {
    'historical-alias-has-access': 1, 'target-oauth-owner-mismatch': 1,
  });
  assert.doesNotMatch(JSON.stringify(result), /fixture|47124/);
});

test('rejects a promoted unverified address and a deleted canonical account', async t => {
  const db = await fixture(t);
  await db.exec(`
    UPDATE legacy.users SET is_email_verified=false WHERE id=47123;
    UPDATE public.users SET deleted_at='2026-01-01' WHERE id=47123;
  `);
  assert.deepEqual((await rehearseIdentityPolicy(db, { approvedOwnerId: 47123 })).blockers, {
    'canonical-target-is-deleted': 1, 'unverified-source-email-needs-disposition': 1,
  });
});

test('missing approval, multiple heads, a partial row cap, or an unexpected table shape all block', async t => {
  const db = await fixture(t);
  assert.equal((await rehearseIdentityPolicy(db)).blockers['owner-review-required'], 1);
  assert.equal((await rehearseIdentityPolicy(db, { maxRows: 1 })).blockers['staging-row-cap-exceeded:sourceUsers'], 1);
  await db.exec("INSERT INTO public.alembic_version VALUES ('1057')");
  assert.deepEqual((await rehearseIdentityPolicy(db)).blockers, { 'unexpected-staging-revision': 1 });
  await db.exec("DELETE FROM public.alembic_version WHERE version_num='1057'; ALTER TABLE public.users DROP COLUMN ip_allowlist");
  assert.deepEqual((await rehearseIdentityPolicy(db)).blockers, { 'missing:users.ip_allowlist': 1 });
});

test('under RLS it refuses a silently filtered view of a real table and rolls back', async t => {
  const db = await fixture(t);
  await db.exec(`
    CREATE ROLE identity_reader;
    GRANT USAGE ON SCHEMA public, legacy TO identity_reader;
    GRANT SELECT ON ALL TABLES IN SCHEMA public, legacy TO identity_reader;
    ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
    CREATE POLICY visible_users ON public.users FOR SELECT TO identity_reader USING (NOT is_blocked);
    SET ROLE identity_reader;
  `);
  await assert.rejects(rehearseIdentityPolicy(db), /row-level security/);
  assert.equal((await db.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'off');
  await db.exec('RESET ROLE');
});

test('rejects implicit staging or invalid owner BEFORE connecting', () => {
  const file = fileURLToPath(new URL('./rehearse-identity-policy.mjs', import.meta.url));
  const env = { ...process.env, PGHOST: '192.0.2.1', PGDATABASE: 'fixture', PGUSER: 'fixture',
    CLEANPAY_APPROVED_OWNER_ID: 'not-an-owner-id' };
  const noFlag = spawnSync(process.execPath, [file], { encoding: 'utf8', env, timeout: 2000 });
  assert.equal(noFlag.status, 1);
  assert.match(noFlag.stderr, /--stopped-staging-copy/);
  const invalid = spawnSync(process.execPath, [file, '--stopped-staging-copy'], { encoding: 'utf8', env, timeout: 2000 });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /no auto-selection/);
});
