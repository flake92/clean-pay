import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { projectPayments } from './project-payment.mjs';

const DEFAULT_MAX_ROWS = 25_000;
const CEILING = 100_000;

export async function auditPaymentHistory(client, { maxRows = DEFAULT_MAX_ROWS } = {}) {
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > CEILING) {
    throw new RangeError('Invalid staging row cap');
  }
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const { rows: revisions } = await client.query(
      'SELECT version_num FROM public.alembic_version LIMIT 2',
    );
    if (revisions.length !== 1 || revisions[0].version_num !== '0064') {
      return { result: 'blocked', report: { blockers: { 'expected-fork-revision-0064': 1 } } };
    }
    const schema = await client.query(`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'transactions'
          AND column_name = 'fulfillment_completed_at'
          AND data_type = 'timestamp with time zone'
      ) AS expected
    `);
    if (!schema.rows[0].expected) {
      return { result: 'blocked', report: { blockers: { 'unexpected-fulfillment-time-type': 1 } } };
    }
    const { rows } = await client.query(`
      SELECT id, user_id, payment_id::text, gateway_type::text, currency::text,
             status::text, fulfillment_status::text, purchase_type::text, cancellation_reason,
             to_char(fulfillment_completed_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
               AS fulfillment_completed_at,
             is_test, pricing->>'original_amount' AS base_price_text,
             pricing->>'final_amount' AS final_price_text
      FROM public.transactions
      ORDER BY id LIMIT $1
    `, [maxRows + 1]);
    if (rows.length > maxRows) {
      return { result: 'blocked', report: { blockers: { 'staging-row-cap-exceeded': 1 }, maxRows } };
    }
    const { result, report } = projectPayments(rows);
    return { result: result === 'blocked' ? 'blocked' : 'projection-check-only', report };
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--staging-copy' ||
      !process.env.PGHOST || !process.env.PGDATABASE || !process.env.PGUSER) {
    console.error('Provide PGHOST, PGDATABASE, PGUSER and --staging-copy for a restored copy.');
    return 1;
  }
  const maxRows = process.env.CLEANPAY_AUDIT_MAX_ROWS === undefined
    ? DEFAULT_MAX_ROWS : Number(process.env.CLEANPAY_AUDIT_MAX_ROWS);
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > CEILING) {
    console.error('CLEANPAY_AUDIT_MAX_ROWS must be an integer from 1 to 100000.');
    return 1;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const outcome = await auditPaymentHistory(client, { maxRows });
    console.log(JSON.stringify(outcome, null, 2));
    return outcome.result === 'blocked' ? 2 : 0;
  } catch {
    console.error('Staging audit failed. Check connectivity, permissions or query limits.');
    return 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
