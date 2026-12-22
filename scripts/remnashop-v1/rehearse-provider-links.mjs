import { open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { mapProviderPayments } from './map-provider-payments.mjs';
import { verifyProviderTarget } from './verify-provider-target.mjs';

const LIMIT = 25_000;
const MAX_FILE = 10 * 1024 * 1024;
const blocked = (reason) => ({ result: 'blocked', blockers: { [reason]: 1 } });

async function readLegacy(client) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const meta = await client.query(`
      SELECT to_regclass('legacy.alembic_version') IS NOT NULL AS "hasVersion",
             EXISTS (
               SELECT 1 FROM information_schema.columns
               WHERE table_schema='legacy' AND table_name='transactions'
                 AND column_name='fulfillment_completed_at'
                 AND data_type='timestamp with time zone'
             ) AS "hasInstant"
    `);
    if (!meta.rows[0].hasVersion || !meta.rows[0].hasInstant) return null;
    const revisions = (await client.query('SELECT version_num FROM legacy.alembic_version LIMIT 2')).rows;
    if (revisions.length !== 1 || revisions[0].version_num !== '0064') return null;
    return (await client.query(`
      SELECT id, user_id, payment_id::text, gateway_type::text, currency::text,
             status::text, fulfillment_status::text, purchase_type::text, cancellation_reason,
             to_char(fulfillment_completed_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS fulfillment_completed_at,
             is_test, pricing->>'original_amount' AS base_price_text,
             pricing->>'final_amount' AS final_price_text
      FROM legacy.transactions ORDER BY id LIMIT $1
    `, [LIMIT + 1])).rows;
  } finally {
    await client.query('ROLLBACK');
  }
}

export async function rehearseProviderLinks(client, evidence) {
  if (!Array.isArray(evidence) || evidence.length > LIMIT) return blocked('invalid-evidence-size');
  // The operator must have stopped staging writers. Legacy and target each
  // get their own read-only snapshot; this is not a cutover coordinator.
  const rows = await readLegacy(client);
  if (!rows) return blocked('expected-legacy-0064-with-timezone');
  if (rows.length > LIMIT) return blocked('staging-row-cap-exceeded');
  const mapping = mapProviderPayments(rows, evidence);
  if (mapping.result === 'blocked') return { result: 'blocked', stage: 'source', report: mapping.report };
  const target = await verifyProviderTarget(client, mapping);
  return { ...target, stage: 'target', report: mapping.report };
}

async function main() {
  if (process.argv.length !== 4 || process.argv[2] !== '--stopped-staging-copy' ||
      !process.env.PGHOST || !process.env.PGDATABASE || !process.env.PGUSER) {
    console.error('Set PGHOST, PGDATABASE and PGUSER, then pass --stopped-staging-copy <verified-evidence.json>.');
    return 1;
  }
  let evidence;
  try {
    const input = process.argv[3];
    await using handle = await open(input);
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > MAX_FILE) throw new Error();
    const raw = await handle.readFile();
    if (raw.length > MAX_FILE) throw new Error();
    evidence = JSON.parse(raw.toString('utf8'));
    if (!Array.isArray(evidence) || evidence.length > LIMIT) throw new Error();
  } catch {
    console.error('Evidence must be a local JSON array with no more than 25000 records and 10 MiB.');
    return 1;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const result = await rehearseProviderLinks(client, evidence);
    console.log(JSON.stringify(result, null, 2));
    return result.result === 'blocked' ? 2 : 0;
  } catch {
    console.error('Rehearsal failed. Check staging connectivity, schema and read permissions.');
    return 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
