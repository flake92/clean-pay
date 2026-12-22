import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { classify, inspect } from './preflight.mjs';

const path = fileURLToPath(new URL('./preflight.mjs', import.meta.url));
const integration = process.env.CLEANPAY_PREFLIGHT_TEST_PG === 'isolated-fixture';

test('identifies supported, forked, already-new and ambiguous source revisions', () => {
  assert.equal(classify(['0046'], new Map()), 'upstream-v0-candidate');
  for (const rev of ['0046_user_merge', '0047', '0064']) {
    assert.equal(classify([rev], new Map()), 'clean-pay-fork');
  }
  assert.equal(classify(['0046'], new Map([['payment_operations', new Set()]])), 'clean-pay-fork');
  assert.equal(classify(['1058'], new Map()), 'not-a-v0-source');
  for (const values of [[], ['0046', '0064'], ['0065'], ['x'], [null]]) {
    assert.equal(classify(values, new Map()), 'unknown');
  }
});

test('CLI refuses to connect when not explicitly configured', () => {
  const env = { ...process.env, PGHOST: '', PGDATABASE: '', PGUSER: '' };
  const run = spawnSync(process.execPath, [path], { env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Set PGHOST, PGDATABASE and PGUSER/);
  assert.equal(run.stdout, '');
});

test('isolated PostgreSQL: fork and unfinished payment blocked; no writes or private fields', {
  skip: !integration,
}, async () => {
  // The harness creates this disposable database. Refuse to run on another db.
  assert.equal(process.env.PGDATABASE, 'cleanpay_preflight_fixture');
  const client = new pg.Client();
  await client.connect();
  try {
    const result = await inspect(client);
    assert.equal(result.result, 'blocked');
    assert.equal(result.source, 'clean-pay-fork');
    assert.deepEqual(result.revisions, ['0064']);
    assert.equal(result.inventory.users, '1');
    assert.equal(result.exceptions.pendingTransactions, '1');
    assert.equal(result.exceptions.unresolvedPaymentOperations, '1');
    assert.equal(result.exceptions.paidButNotFulfilled, '1');
    assert.equal(result.exceptions.giftTransactions, '1');
    assert.equal(result.exceptions.usersWithPasswords, '1');
    assert.equal(result.exceptions.mergedUsers, '0');
    assert.ok(result.blockers.includes('legacy-schema-already-present'));
    const run = spawnSync(process.execPath, [path], { encoding: 'utf8' });
    assert.equal(run.status, 2, run.stderr);
    assert.doesNotMatch(run.stdout, /fixture-secret|fixture@example.test/);
    assert.deepEqual(JSON.parse(run.stdout), result);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 1);

    // Prove the transaction itself blocks writes when used by an elevated role.
    await assert.rejects(inspect({ query: async (sql, parameters) => {
      if (sql.startsWith('SELECT to_regnamespace')) {
        return client.query('DELETE FROM public.users');
      }
      return client.query(sql, parameters);
    }}), { code: '25006' });
    assert.equal((await client.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 1);
  } finally {
    await client.end();
  }
});
