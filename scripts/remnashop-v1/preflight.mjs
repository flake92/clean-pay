// Read-only inventory. Uses libpq-style PG* environment variables; never logs DSNs or rows.
import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { reconcile } from './reconcile.mjs';

const tracked = [
  'users', 'subscriptions', 'transactions', 'payment_gateways',
  'user_oauth_providers', 'user_merge_audit', 'payment_operations',
  'payment_webhook_events', 'referral_rewards', 'referral_reward_resolutions',
  'referral_reward_backfill_audits', 'subscription_email_reminders',
  'web_push_subscriptions', 'notification_deliveries', 'notification_feed_items',
];
const forkTables = tracked.slice(5).filter((name) => name !== 'referral_rewards');

export function classify(revisions, tables) {
  if (revisions.length !== 1 || typeof revisions[0] !== 'string') return 'unknown';
  const rev = revisions[0];
  if (rev === '0046_user_merge' || /^00(?:4[7-9]|5[0-9]|6[0-4])$/.test(rev)) {
    return 'clean-pay-fork';
  }
  if (/^00(?:0[1-9]|[1-3][0-9]|4[0-6])$/.test(rev)) {
    return forkTables.some((name) => tables.has(name)) ? 'clean-pay-fork' : 'upstream-v0-candidate';
  }
  if (/^10[0-9]{2}$/.test(rev)) return 'not-a-v0-source';
  return 'unknown';
}

export async function inspect(client) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    const { rows } = await client.query(`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])
    `, [['alembic_version', ...tracked]]);
    const tables = new Map();
    for (const { table_name: table, column_name: column } of rows) {
      if (!tables.has(table)) tables.set(table, new Set());
      tables.get(table).add(column);
    }
    const revisions = tables.get('alembic_version')?.has('version_num')
      ? (await client.query('SELECT version_num FROM public.alembic_version LIMIT 2')).rows
          .map((row) => row.version_num)
      : [];
    const legacy = (await client.query(
      "SELECT to_regnamespace('legacy') IS NOT NULL AS present",
    )).rows[0].present;
    const source = classify(revisions, tables);
    const inventory = {};
    if (source === 'clean-pay-fork' || source === 'upstream-v0-candidate') {
      for (const table of tracked) {
        if (!tables.has(table)) continue;
        // Table names originate exclusively in the fixed allowlist above.
        inventory[table] = (await client.query(
          `SELECT count(*)::text AS count FROM public."${table}"`,
        )).rows[0].count;
      }
    }
    async function count(table, columns, predicate) {
      if (!columns.every((c) => tables.get(table)?.has(c))) return null;
      return (await client.query(
        `SELECT count(*)::text AS count FROM public."${table}" WHERE ${predicate}`,
      )).rows[0].count;
    }
    const onV0 = source === 'clean-pay-fork' || source === 'upstream-v0-candidate';
    const exceptions = onV0 ? {
      pendingTransactions: await count('transactions', ['status'], "status::text = 'PENDING'"),
      unresolvedPaymentOperations: await count(
        'payment_operations', ['status'], "status::text IS DISTINCT FROM 'SUCCEEDED'",
      ),
      paidButNotFulfilled: await count(
        'transactions', ['status', 'fulfillment_status'],
        "status::text = 'COMPLETED' AND fulfillment_status::text IS DISTINCT FROM 'SUCCEEDED'",
      ),
      giftTransactions: await count('transactions', ['purchase_type'], "purchase_type::text = 'GIFT'"),
      usersWithPasswords: await count('users', ['password_hash'], 'password_hash IS NOT NULL'),
      mergedUsers: await count('users', ['merged_into_user_id'], 'merged_into_user_id IS NOT NULL'),
    } : {};
    const blockers = [];
    if (source !== 'upstream-v0-candidate') blockers.push(source);
    if (legacy) blockers.push('legacy-schema-already-present');
    for (const table of ['users', 'subscriptions', 'transactions', 'payment_gateways']) {
      if (!tables.has(table)) blockers.push(`missing-visible-table:${table}`);
    }
    if (!tables.get('transactions')?.has('payment_id')) blockers.push('missing-visible-payment-id');
    for (const key of ['pendingTransactions', 'unresolvedPaymentOperations', 'paidButNotFulfilled']) {
      if (exceptions[key] != null && exceptions[key] !== '0') blockers.push(key);
    }
    if (onV0 && exceptions.pendingTransactions == null) blockers.push('pending-transactions-unverified');
    return {
      target: 'remnashop/remnashop@v1.1.1',
      // Suppress arbitrary contents of alembic_version (only print revision-like values).
      revisions: revisions.map((r) => typeof r === 'string' && /^\d{4}(?:_user_merge)?$/.test(r) ? r : '<unknown>'),
      source, legacy, inventory, exceptions, blockers,
      result: blockers.length ? 'blocked' : 'eligible-for-isolated-rehearsal-only',
    };
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  // Require an explicit destination so an omitted variable cannot select a local
  // default database. Credentials can be supplied via PGPASSFILE or PGPASSWORD.
  if (!process.env.PGHOST || !process.env.PGDATABASE || !process.env.PGUSER) {
    console.error('Set PGHOST, PGDATABASE and PGUSER for the read-only database account.');
    return 1;
  }
  const mode = process.argv[2] ?? 'preflight';
  if (process.argv.length > 3 || !['preflight', 'reconcile-staging'].includes(mode)) {
    console.error('Usage: preflight.mjs [preflight|reconcile-staging]');
    return 1;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const report = await (mode === 'reconcile-staging' ? reconcile(client) : inspect(client));
    console.log(JSON.stringify(report, null, 2));
    return report.blockers.length ? 2 : 0;
  } catch {
    console.error('Inventory failed. Verify connectivity, TLS, read permissions and query time limits.');
    return 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
