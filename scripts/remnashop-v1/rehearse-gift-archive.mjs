import { classifyGiftLifecycle, readNormalizedGiftSnapshot } from './inspect-gift-lifecycle.mjs';

const CAP = 25_000;
const empty = code => ({ result: 'blocked', blockers: { [code]: 1 } });
const compatibleArchiveFlags = new Set(['gift-compatibility-required-before-cutover','gift-claim-is-not-entitlement-proof']);
const timestamp = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,19) === v.slice(0,19);

export function planGiftArchive(snapshot, { asOf, maxRows = CAP } = {}) {
  const { payments, codes, claims } = snapshot;
  const classification = classifyGiftLifecycle(payments,codes,claims,{asOf,maxRows});
  const integrity = Object.fromEntries(Object.entries(classification.blockers)
    .filter(([name]) => !compatibleArchiveFlags.has(name)));
  if (Object.keys(integrity).length) return { report: { result: 'blocked', blockers: integrity }, rows: null };
  const codeByPayment = new Map(codes.map(row => [row.gift_payment_id.toLowerCase(),row]));
  const claimByCode = new Map(claims.map(row => [row.promocode_id,row]));
  const rows = payments.map(payment => {
    const code = codeByPayment.get(payment.payment_id.toLowerCase());
    const claim = code ? claimByCode.get(code.id) : undefined;
    const state = claim ? 'CLAIM_UNCONFIRMED' : !code ? 'TERMINAL_WITHOUT_CODE'
      : code.is_active && (code.expires_at === null || code.expires_at > asOf) ? 'UNUSED_AT_SNAPSHOT' : 'UNAVAILABLE_AT_SNAPSHOT';
    return {
      payment_id: payment.payment_id.toLowerCase(), historical_buyer_id: payment.user_id,
      code_ref: code?.id ?? null, source_payment_status: payment.status,
      source_fulfillment_status: payment.fulfillment_status,
      source_payment_anonymous_flag: payment.gift_anonymous, source_code_anonymous_flag: code?.gift_anonymous ?? null,
      state, expires_at: code?.expires_at ?? null, first_claim_at: claim?.first_claim_at ?? null,
      claims: claim?.claim_count ?? 0, redeemable: false, recipient_buyer_visible: false,
    };
  });
  return { report: { result: 'gift-metadata-archive-plan-only', count: rows.length, blockers: {} },
    rows: rows.sort((a,b) => a.payment_id < b.payment_id ? -1 : a.payment_id > b.payment_id ? 1 : 0) };
}

const cols = ['payment_id','historical_buyer_id','code_ref','source_payment_status','source_fulfillment_status',
  'source_payment_anonymous_flag','source_code_anonymous_flag','state','expires_at','first_claim_at',
  'claims','redeemable','recipient_buyer_visible'].join(', ');
const expected = `SELECT ${cols}
  FROM jsonb_populate_recordset(NULL::pg_temp.cleanpay_gift_archive, $1::jsonb)`;

// Fixture-only. Legacy 0064 must be in legacy, initialized 1058 in public.
// Writes are confined to a private temporary table and are always rolled back.
// The archive is NOT a redeemable gift, token store, or provider confirmation.
export async function rehearseGiftArchive(client, { asOf, maxRows = CAP } = {}) {
  if (!timestamp(asOf) || !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid gift archive scope');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query('SET LOCAL row_security = off');
    const { rows: target } = await client.query(`
      SELECT EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname='alembic_version' AND c.relkind='r' AND c.relpersistence='p'
      ) AS present
    `);
    if (!target[0].present) return empty('expected-gift-target-revision-table');
    const { rows: revs } = await client.query('SELECT version_num FROM public.alembic_version LIMIT 2');
    if (revs.length !== 1 || revs[0].version_num !== '1058') return empty('expected-gift-target-1058');
    const snapshot = await readNormalizedGiftSnapshot(client,{schema:'legacy',maxRows});
    if (snapshot.error) return empty(snapshot.error);
    const plan = planGiftArchive(snapshot,{asOf,maxRows});
    if (!plan.rows) return plan.report;
    // NO IF NOT EXISTS: a pre-existing, altered table must fail rather than
    // receive these private identifiers. No persistent or public schema writes.
    await client.query(`
      CREATE TEMP TABLE cleanpay_gift_archive (
        payment_id uuid PRIMARY KEY,historical_buyer_id integer NOT NULL,
        code_ref integer UNIQUE,source_payment_status text NOT NULL,source_fulfillment_status text NOT NULL,
        source_payment_anonymous_flag boolean NOT NULL,source_code_anonymous_flag boolean,
        state text NOT NULL CHECK(state IN ('CLAIM_UNCONFIRMED','TERMINAL_WITHOUT_CODE','UNUSED_AT_SNAPSHOT','UNAVAILABLE_AT_SNAPSHOT')),
        expires_at timestamptz,first_claim_at timestamptz,claims integer NOT NULL CHECK(claims BETWEEN 0 AND 1),
        redeemable boolean NOT NULL CHECK(NOT redeemable),
        recipient_buyer_visible boolean NOT NULL CHECK(NOT recipient_buyer_visible)
      ) ON COMMIT DROP
    `);
    const data = JSON.stringify(plan.rows);
    if (plan.rows.length) await client.query(`INSERT INTO pg_temp.cleanpay_gift_archive(${cols}) ${expected}`,[data]);
    const { rows: check } = await client.query(`
      WITH expected AS MATERIALIZED (${expected}), saved AS MATERIALIZED (
        SELECT ${cols} FROM pg_temp.cleanpay_gift_archive
      )
      SELECT NOT EXISTS (TABLE expected EXCEPT ALL TABLE saved)
        AND NOT EXISTS (TABLE saved EXCEPT ALL TABLE expected) AS exact
    `,[data]);
    if (!check[0].exact) return empty('gift-archive-roundtrip-mismatch');
    return { result: 'gift-metadata-archive-rehearsed-and-rolled-back', count: plan.rows.length, blockers: {} };
  } finally {
    await client.query('ROLLBACK');
  }
}
