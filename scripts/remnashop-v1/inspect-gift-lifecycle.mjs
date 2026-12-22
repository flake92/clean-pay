const CAP = 25_000;
const validId = n => Number.isInteger(n) && n > 0 && n <= 2_147_483_647;
const validUuid = v => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(v);
const iso = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,19) === v.slice(0,19);
const empty = code => ({ result: 'blocked', blockers: { [code]: 1 } });

export function classifyGiftLifecycle(payments, codes, claims, { asOf, maxRows = CAP } = {}) {
  if (!iso(asOf) || !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid gift audit options');
  if (![payments,codes,claims].every(rows => Array.isArray(rows) && rows.length <= maxRows)) return empty('gift-input-missing-or-over-cap');
  const counts = { payments: payments.length, associatedCodes: codes.length, pendingOrInFlight: 0,
    terminalWithoutCode: 0, unusedWithinDeadline: 0, unavailableWithoutClaim: 0,
    claimedNeedsPanelReconciliation: 0, historicalPrivacyFlagDifferences: 0 };
  const blockers = {};
  const note = code => { blockers[code] = (blockers[code] ?? 0) + 1; };
  const byPayment = new Map(), byCode = new Map(), byClaim = new Map(), ids = new Set(), codeIds = new Set();
  for (const row of payments) {
    if (!row || !validId(row.id) || !validId(row.user_id) || !validUuid(row.payment_id)
      || typeof row.gift_anonymous !== 'boolean' || typeof row.is_test !== 'boolean'
      || !['COMPLETED','REFUNDED','PENDING','FAILED','CANCELED'].includes(row.status)
      || !['SUCCEEDED','NOT_STARTED','PROCESSING','MANUAL_REQUIRED'].includes(row.fulfillment_status)) {
      note('invalid-gift-payment'); continue;
    }
    const key = row.payment_id.toLowerCase();
    if (ids.has(row.id) || byPayment.has(key)) note('duplicate-gift-payment');
    else { ids.add(row.id); byPayment.set(key,row); }
  }
  for (const row of codes) {
    if (!row || !validId(row.id) || !validUuid(row.gift_payment_id) || (row.expires_at !== null && !iso(row.expires_at))
      || typeof row.gift_anonymous !== 'boolean' || typeof row.is_active !== 'boolean'
      || row.reward_type !== 'SUBSCRIPTION' || row.max_activations !== 1 || row.is_reusable !== false || row.has_plan !== true) {
      note('invalid-single-use-gift-code-shape'); continue;
    }
    const key = row.gift_payment_id.toLowerCase();
    if (codeIds.has(row.id) || byCode.has(key)) {note('duplicate-code-for-gift-payment'); continue;}
    codeIds.add(row.id);
    byCode.set(key,row);
    const payment = byPayment.get(key);
    if (!payment) note('gift-code-without-payment');
    else if (!validId(row.gift_buyer_id) || row.gift_buyer_id !== payment.user_id) note('gift-buyer-missing-or-mismatched');
    // Later fork code always hides the buyer from recipients; its old column
    // can differ without endorsing disclosure. Never emit a buyer or code.
    if (payment && row.gift_anonymous !== payment.gift_anonymous) counts.historicalPrivacyFlagDifferences++;
  }
  for (const claim of claims) {
    if (!claim || !validId(claim.promocode_id) || !codeIds.has(claim.promocode_id)
      || !Number.isInteger(claim.claim_count) || claim.claim_count < 1
      || !iso(claim.first_claim_at) || byClaim.has(claim.promocode_id)) {
      note('invalid-gift-activation-aggregate'); continue;
    }
    byClaim.set(claim.promocode_id,claim);
    if (claim.claim_count > 1) note('multiple-claims-on-single-use-gift');
  }
  for (const [key,payment] of byPayment) {
    const code = byCode.get(key);
    if (payment.is_test) { note('test-gift-requires-separate-disposition'); continue; }
    if (payment.status === 'PENDING' || ['PROCESSING','MANUAL_REQUIRED'].includes(payment.fulfillment_status)) {
      counts.pendingOrInFlight++;
      note('gift-payment-or-issuance-in-flight');
      continue;
    }
    if (payment.status !== 'COMPLETED') {
      if (code || payment.fulfillment_status === 'SUCCEEDED') note('non-paid-gift-has-issuance-evidence');
      else counts.terminalWithoutCode++;
      continue;
    }
    if (payment.fulfillment_status !== 'SUCCEEDED' || !code) { note('paid-gift-issuance-unverified'); continue; }
    const claim = byClaim.get(code.id);
    if (claim) {
      counts.claimedNeedsPanelReconciliation++;
      note('gift-claim-is-not-entitlement-proof');
      if ((code.expires_at !== null && claim.first_claim_at > code.expires_at) || claim.first_claim_at > asOf) note('gift-claim-outside-valid-time');
    } else if (code.is_active && (code.expires_at === null || code.expires_at > asOf)) counts.unusedWithinDeadline++;
    else counts.unavailableWithoutClaim++;
  }
  // 1058 does not represent this lifecycle; even clean rows are not grantable.
  if (payments.length || codes.length || claims.length) note('gift-compatibility-required-before-cutover');
  return { result: Object.keys(blockers).length ? 'blocked' : 'no-gifts-in-this-snapshot-only', counts, blockers };
}

// Caller must already hold an isolated snapshot transaction. The schema name
// is a fixed staging selector, never an arbitrarily interpolated identifier.
export async function readNormalizedGiftSnapshot(client, { schema, maxRows = CAP } = {}) {
  if (!['legacy','public'].includes(schema) || !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > CAP) {
    throw new RangeError('Invalid gift snapshot scope');
  }
  const { rows: names } = await client.query(`
    SELECT c.relname AS relation
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$1 AND c.relkind='r' AND c.relpersistence='p'
      AND c.relname IN ('alembic_version','transactions','promocodes','promocode_activations')
  `, [schema]);
  if (names.length !== 4) return { error: 'expected-gift-source-tables' };
  const { rows: revs } = await client.query(`SELECT version_num FROM ${schema}.alembic_version LIMIT 2`);
  if (revs.length !== 1 || revs[0].version_num !== '0064') return { error: 'expected-gift-source-0064' };
  const { rows: payments } = await client.query(`
    SELECT id,user_id,payment_id::text,status::text,fulfillment_status::text,gift_anonymous,is_test
    FROM ${schema}.transactions WHERE purchase_type::text='GIFT' LIMIT $1
  `, [maxRows + 1]);
  const { rows: codes } = await client.query(`
    SELECT id,gift_payment_id::text,gift_buyer_id,gift_anonymous,is_active,
      reward_type::text,max_activations,is_reusable,
      jsonb_typeof(plan_snapshot::jsonb)='object' AS has_plan,
      to_char(expires_at,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at
    FROM ${schema}.promocodes WHERE gift_payment_id IS NOT NULL OR gift_buyer_id IS NOT NULL OR gift_anonymous IS TRUE LIMIT $1
  `, [maxRows + 1]);
  if (payments.length > maxRows || codes.length > maxRows) return { error: 'gift-source-row-cap-exceeded' };
  // Only aggregated claims are read: no code or recipient identifier.
  const { rows: claims } = await client.query(`
    SELECT promocode_id, count(*)::int AS claim_count,
      to_char(min(activated_at),'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS first_claim_at
    FROM ${schema}.promocode_activations WHERE promocode_id=ANY($1::int[])
    GROUP BY promocode_id
  `, [codes.map(row => row.id)]);
  return { payments, codes, claims };
}

export async function inspectGiftLifecycle(client, { asOf, maxRows = CAP } = {}) {
  if (!iso(asOf) || !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid gift audit options');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query('SET LOCAL row_security = off');
    const snapshot = await readNormalizedGiftSnapshot(client, { schema: 'public', maxRows });
    if (snapshot.error) return empty(snapshot.error);
    return classifyGiftLifecycle(snapshot.payments,snapshot.codes,snapshot.claims,{asOf,maxRows});
  } finally {
    await client.query('ROLLBACK');
  }
}
