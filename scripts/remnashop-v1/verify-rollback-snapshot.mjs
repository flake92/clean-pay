import pg from 'pg';
import { pathToFileURL } from 'node:url';

const CAP = 25_000;
// Fixed projection only: no passwords, addresses, tokens, gateway settings
// or raw webhook contents. Results contain only the cardinality of each diff.
const projections = {
  users: ['id','merged_into_user_id','current_subscription_id','role::text','is_blocked','is_email_verified'],
  subscriptions: ['id','user_id','status::text','expire_at'],
  transactions: ['id','user_id','payment_id','gateway_type::text','currency::text','status::text','purchase_type::text',
    'fulfillment_status::text','fulfillment_started_at','fulfillment_completed_at','cancellation_reason','gift_anonymous',
    'is_test','pricing::jsonb'],
  referrals: ['id','referrer_id','referred_id'],
  referral_rewards: ['id','referral_id','user_id','type::text','is_issued','state::text','source_transaction_id'],
  payment_operations: ['id','user_id','status','transaction_id'],
  payment_webhook_events: ['id','payment_id','gateway_type::text','status::text','manual_required_at'],
  payment_gateways: ['id','web_only'],
  // Preserve gift ownership, reward metadata and activation lineage on rollback.
  // Never read the redeemable code; exact backup integrity is a separate gate.
  promocodes: ['id','is_active','reward_type::text','reward','plan_snapshot','availability::text','expires_at',
    'max_activations','is_reusable','gift_payment_id','gift_buyer_id','gift_anonymous'],
  promocode_activations: ['id','promocode_id','user_id','activated_at'],
};
const blocked = reason => ({ result: 'blocked', blockers: [reason] });

// public: restored 0064; baseline_0064: independent, verified pre-cutover
// copy of the same snapshot. This verifies selected data only, not the
// provenance of the baseline and not whether there were later v1 writes.
export async function verifyRollbackSnapshot(client, { maxRows = CAP } = {}) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid row cap');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query('SET LOCAL row_security = off');
    const { rows } = await client.query(`
      SELECT n.nspname AS ns, c.relname AS relation, a.attname AS field, t.typname AS kind
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      JOIN pg_type t ON t.oid=a.atttypid
      WHERE n.nspname IN ('baseline_0064','public') AND c.relkind='r' AND c.relpersistence='p'
        AND c.relname=ANY($1::text[])
    `, [['alembic_version', ...Object.keys(projections)]]);
    const field = (ns, relation, name) => rows.find(r => r.ns === ns && r.relation === relation && r.field === name);
    for (const schema of ['baseline_0064', 'public']) {
      const expected = field(schema, 'alembic_version', 'version_num');
      if (!expected || !['text', 'varchar'].includes(expected.kind)) return blocked('missing-revision-table:' + schema);
      const { rows: version } = await client.query(`SELECT version_num FROM ${schema}.alembic_version LIMIT 2`);
      if (version.length !== 1 || version[0].version_num !== '0064') return blocked('unexpected-rollback-revision:' + schema);
    }
    const tables = {};
    for (const [table, columns] of Object.entries(projections)) {
      for (const expr of columns) {
        const name = expr.split('::', 1)[0];
        const baseline = field('baseline_0064', table, name);
        const restored = field('public', table, name);
        if (!baseline || !restored || baseline.kind !== restored.kind) return blocked('missing-or-mismatched-column:' + table + '.' + name);
      }
      const cols = columns.join(', ');
      const { rows: diff } = await client.query(`
        WITH before_rows AS MATERIALIZED (SELECT ${cols} FROM baseline_0064.${table} LIMIT $1),
             restored_rows AS MATERIALIZED (SELECT ${cols} FROM public.${table} LIMIT $1)
        SELECT
          (SELECT count(*)::text FROM before_rows) AS baseline,
          (SELECT count(*)::text FROM restored_rows) AS restored,
          (SELECT count(*)::text FROM (TABLE before_rows EXCEPT ALL TABLE restored_rows) AS missing_rows) AS missing,
          (SELECT count(*)::text FROM (TABLE restored_rows EXCEPT ALL TABLE before_rows) AS extra_rows) AS extra
      `, [maxRows + 1]);
      const row = diff[0];
      if (Number(row.baseline) > maxRows || Number(row.restored) > maxRows) return blocked('rollback-row-cap-exceeded:' + table);
      tables[table] = row;
    }
    const blockers = Object.entries(tables).filter(([, row]) => row.missing !== '0' || row.extra !== '0')
      .map(([table]) => 'rollback-data-diff:' + table);
    return { result: blockers.length ? 'blocked' : 'rollback-critical-projection-parity-only', tables, blockers };
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  const { PGHOST, PGDATABASE, PGUSER } = process.env;
  if (process.argv.length !== 3 || process.argv[2] !== '--stopped-rollback-copy' || !PGHOST || !PGDATABASE || !PGUSER) {
    console.error('Use --stopped-rollback-copy and explicit PGHOST, PGDATABASE and PGUSER for an isolated restored copy.');
    return 1;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const result = await verifyRollbackSnapshot(client);
    console.log(JSON.stringify(result, null, 2));
    return result.result === 'blocked' ? 2 : 0;
  } catch {
    console.error('Rollback snapshot check failed. Verify the isolated restored copy, baseline provenance, schema and read permissions.');
    return 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
