import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { planMergeAliases } from './plan-merge-aliases.mjs';

const CAP = 25_000;
const recognizedStatus = new Set(['ACTIVE', 'LIMITED', 'EXPIRED', 'DISABLED', 'DELETED']);
const id = value => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
const nullableId = value => value === null || id(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(value);
const blocked = (stage, blockers) => ({ result: 'blocked', stage, blockers });
const oneBlock = (stage, reason) => blocked(stage, { [reason]: 1 });

function index(rows, valid, note, error) {
  const idx = new Map();
  for (const row of rows) {
    if (!row || !id(row.id) || !valid(row) || idx.has(row.id)) note(error);
    else idx.set(row.id, row);
  }
  return idx;
}

// Evidence must be independently verified against the stopped legacy copy and
// panel records; it is not inferred from a current subscription pointer.
export function compareOwnerLinks(source, target, { entitlementEvidence = [] } = {}) {
  if (!Array.isArray(entitlementEvidence) || entitlementEvidence.length > CAP) return oneBlock('source', 'invalid-entitlement-evidence');
  const { report, canonicalFor } = planMergeAliases(source.users, { maxRows: CAP });
  if (!canonicalFor) return blocked('source', report.blockers);
  const problems = {};
  const note = name => { problems[name] = (problems[name] ?? 0) + 1; };
  const failed = () => Object.keys(problems).length > 0;
  const bySub = index(source.subscriptions, row => id(row.user_id) && recognizedStatus.has(row.status), note, 'invalid-source-subscription');
  const byPayment = index(source.transactions, row => id(row.user_id) && uuid(row.payment_id), note, 'invalid-source-payment');
  const byReferral = index(source.referrals, row => id(row.referrer_id) && id(row.referred_id), note, 'invalid-source-referral');
  if (failed()) return blocked('source', problems);

  const current = new Map();
  for (const row of source.users) {
    const pointer = row.current_subscription_id;
    if (pointer === null) continue;
    if (!id(pointer)) { note('invalid-current-subscription-pointer'); continue; }
    const sub = bySub.get(pointer);
    // An old alias cannot independently promote a subscription. If source
    // pointers disagree, the rehearsal must stop rather than pick a winner.
    if (canonicalFor(row.id) !== row.id) { note('alias-has-current-pointer'); continue; }
    if (!sub || canonicalFor(sub.user_id) !== row.id || sub.status === 'DELETED') {
      note('invalid-current-subscription-owner'); continue;
    }
    if (current.has(pointer)) note('duplicate-current-subscription-pointer');
    else current.set(pointer, row.id);
  }

  for (const row of bySub.values()) {
    if (canonicalFor(row.user_id) === null) note('subscription-owner-missing');
  }
  const evidenceById = index(entitlementEvidence, row => uuid(row.payment_id)
    && nullableId(row.target_subscription_id) && nullableId(row.fulfilled_subscription_id)
    && (row.target_subscription_id !== null || row.fulfilled_subscription_id !== null), note, 'invalid-entitlement-evidence');
  for (const [paymentId, evidence] of evidenceById) {
    if (byPayment.get(paymentId)?.payment_id !== evidence.payment_id) note('entitlement-evidence-payment-mismatch');
  }
  for (const row of byPayment.values()) {
    const family = canonicalFor(row.user_id);
    if (family === null) { note('payment-owner-missing'); continue; }
    const evidence = evidenceById.get(row.id);
    if (!evidence) continue;
    for (const link of [evidence.target_subscription_id, evidence.fulfilled_subscription_id]) {
      if (link === null) continue;
      const sub = bySub.get(link);
      if (!sub || canonicalFor(sub.user_id) !== family) note('payment-subscription-outside-owner-family');
    }
  }

  const projectedEdges = new Map();
  const incoming = new Map();
  for (const row of byReferral.values()) {
    const parent = canonicalFor(row.referrer_id);
    const child = canonicalFor(row.referred_id);
    if (parent === null || child === null) note('referral-owner-missing');
    else if (parent === child) note('projected-referral-self-link');
    else if (incoming.has(child)) note('projected-referral-duplicate-recipient');
    else {
      incoming.set(child, parent);
      projectedEdges.set(row.id, [parent, child]);
    }
  }
  // With unique incoming edges, mark visited chains once to keep detection linear.
  const visited = new Set();
  for (const start of incoming.keys()) {
    let node = start;
    const chain = new Set();
    while (incoming.has(node) && !visited.has(node)) {
      if (chain.has(node)) { note('projected-referral-cycle'); break; }
      chain.add(node);
      node = incoming.get(node);
    }
    for (const member of chain) visited.add(member);
  }
  if (failed()) return blocked('source', problems);

  const targetUsers = index(target.users, () => true, note, 'invalid-target-user');
  const targetSubs = index(target.subscriptions, row => id(row.user_id) && recognizedStatus.has(row.status), note, 'invalid-target-subscription');
  const targetPay = index(target.transactions, row => id(row.user_id) && uuid(row.idempotency_key) && nullableId(row.target_subscription_id)
    && nullableId(row.fulfilled_subscription_id), note, 'invalid-target-payment');
  const targetRefs = index(target.referrals, row => id(row.referrer_id) && id(row.referred_id), note, 'invalid-target-referral');
  if (failed()) return blocked('target', problems);

  for (const [key, row] of bySub) {
    const actual = targetSubs.get(key);
    if (!actual) { note('target-subscription-missing'); continue; }
    const currentOwner = current.get(key);
    if (actual.user_id !== (currentOwner ?? row.user_id) || !targetUsers.has(actual.user_id)) note('target-subscription-owner-mismatch');
    if ((actual.status !== 'DELETED') !== current.has(key)) note('target-subscription-archive-mismatch');
  }
  for (const key of targetSubs.keys()) if (!bySub.has(key)) note('unexpected-target-subscription');
  for (const [key, row] of byPayment) {
    const actual = targetPay.get(key);
    if (!actual) { note('target-payment-missing'); continue; }
    if (actual.user_id !== row.user_id || !targetUsers.has(actual.user_id)) note('target-payment-historical-owner-mismatch');
    if (actual.idempotency_key !== row.payment_id) note('target-payment-idempotency-key-mismatch');
    const evidence = evidenceById.get(key);
    if (!evidence && (actual.target_subscription_id !== null || actual.fulfilled_subscription_id !== null)) {
      note('target-payment-subscription-link-unverified');
    } else if (evidence && (actual.target_subscription_id !== evidence.target_subscription_id
      || actual.fulfilled_subscription_id !== evidence.fulfilled_subscription_id)) note('target-payment-subscription-link-mismatch');
  }
  for (const key of targetPay.keys()) if (!byPayment.has(key)) note('unexpected-target-payment');
  for (const [key, [parent, child]] of projectedEdges) {
    const actual = targetRefs.get(key);
    if (!actual) { note('target-referral-missing'); continue; }
    if (actual.referrer_id !== parent || actual.referred_id !== child || !targetUsers.has(parent)
      || !targetUsers.has(child)) note('target-referral-owner-mismatch');
  }
  for (const key of targetRefs.keys()) if (!projectedEdges.has(key)) note('unexpected-target-referral');

  return failed() ? blocked('target', problems) : {
    result: 'owner-link-parity-only',
    counts: { currentSubscriptions: current.size, historicalSubscriptions: bySub.size - current.size,
      historicalPayments: byPayment.size, referralLinks: projectedEdges.size,
      paymentLinksWithEvidence: evidenceById.size, paymentsWithoutLinkEvidence: byPayment.size - evidenceById.size },
    // The audit never checks login grants, role policy, panel ownership or balance.
    blockers: {},
  };
}

const common = {
  subscriptions: 'id, user_id, status::text',
  referrals: 'id, referrer_id, referred_id',
};

export async function rehearseOwnerLinks(client, { maxRows = CAP, entitlementEvidence = [] } = {}) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid row cap');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query('SET LOCAL row_security = off');
    const { rows } = await client.query(`
      SELECT n.nspname AS ns, c.relname AS relation
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('legacy','public') AND c.relkind='r' AND c.relpersistence='p'
        AND c.relname=ANY($1::text[])
    `, [['alembic_version', 'users', 'transactions', ...Object.keys(common)]]);
    for (const [schema, version] of [['legacy', '0064'], ['public', '1058']]) {
      const expected = ['alembic_version', 'users', 'transactions', ...Object.keys(common)];
      if (!expected.every(table => rows.some(r => r.ns === schema && r.relation === table))) {
        return oneBlock(schema === 'legacy' ? 'source' : 'target', 'expected-staging-tables');
      }
      const { rows: versions } = await client.query(`SELECT version_num FROM ${schema}.alembic_version LIMIT 2`);
      if (versions.length !== 1 || versions[0].version_num !== version) {
        return oneBlock(schema === 'legacy' ? 'source' : 'target', 'unexpected-staging-revision');
      }
    }
    const data = {};
    for (const schema of ['legacy', 'public']) {
      const projections = { users: schema === 'legacy' ? 'id, merged_into_user_id, current_subscription_id' : 'id',
        transactions: schema === 'legacy' ? 'id, user_id, payment_id::text'
          : 'id, user_id, idempotency_key, target_subscription_id, fulfilled_subscription_id', ...common };
      data[schema] = {};
      for (const [table, columns] of Object.entries(projections)) {
        const { rows: selected } = await client.query(`SELECT ${columns} FROM ${schema}.${table} LIMIT $1`, [maxRows + 1]);
        if (selected.length > maxRows) return oneBlock(schema === 'legacy' ? 'source' : 'target', 'staging-row-cap-exceeded:' + table);
        data[schema][table] = selected;
      }
    }
    return compareOwnerLinks(data.legacy, data.public, { entitlementEvidence });
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  const { PGHOST, PGDATABASE, PGUSER } = process.env;
  if (process.argv.length !== 3 || process.argv[2] !== '--stopped-staging-copy' || !PGHOST || !PGDATABASE || !PGUSER) {
    console.error('Use --stopped-staging-copy and explicit PGHOST, PGDATABASE and PGUSER for an isolated restored copy.');
    return 1;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const result = await rehearseOwnerLinks(client);
    console.log(JSON.stringify(result, null, 2));
    return result.result === 'blocked' ? 2 : 0;
  } catch {
    console.error('Ownership rehearsal failed. Verify the isolated copy, schema and read permissions.');
    return 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
