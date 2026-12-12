import { planMergeAliases } from './plan-merge-aliases.mjs';
import { planIssuedRewardHistory } from './plan-issued-reward-history.mjs';

const CAP = 25_000;
const LEVELS = new Map([['FIRST', 1], ['SECOND', 2]]);
const validId = n => Number.isInteger(n) && n > 0 && n <= 2_147_483_647;
const instant = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(s);
const block = (stage, blockers) => ({ result: 'blocked', stage, blockers });
const one = (stage, reason) => block(stage, { [reason]: 1 });

// Exposed to an eventual staging orchestrator. Never serialize the projection;
// the values include internal account IDs. Only the aggregate report is safe.
export function planReferralRows(sourceUsers, sourceReferrals, { maxRows = CAP } = {}) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid row cap');
  if (!Array.isArray(sourceReferrals) || sourceReferrals.length > maxRows) {
    return { report: one('source', 'referral-input-missing-or-over-cap'), rows: null };
  }
  const { report, canonicalFor } = planMergeAliases(sourceUsers, { maxRows });
  if (!canonicalFor) return { report: block('source', report.blockers), rows: null };
  const blockers = {};
  const note = name => { blockers[name] = (blockers[name] ?? 0) + 1; };
  const incoming = new Map(), ids = new Set(), rows = [];
  for (const row of sourceReferrals) {
    if (!row || !validId(row.id) || !validId(row.referrer_id) || !validId(row.referred_id) || !LEVELS.has(row.level)
      || !instant(row.created_at) || !instant(row.updated_at) || row.updated_at < row.created_at) {
      note('invalid-referral-row'); continue;
    }
    if (ids.has(row.id)) { note('duplicate-referral-id'); continue; }
    ids.add(row.id);
    const parent = canonicalFor(row.referrer_id), child = canonicalFor(row.referred_id);
    if (parent === null || child === null) { note('referral-user-missing'); continue; }
    if (parent === child) { note('referral-becomes-self-link'); continue; }
    if (incoming.has(child)) { note('duplicate-canonical-referral-recipient'); continue; }
    incoming.set(child, parent);
    rows.push({ id: row.id, referrer_id: parent, referred_id: child, level: LEVELS.get(row.level),
      created_at: row.created_at, updated_at: row.updated_at });
  }
  const visited = new Set();
  for (const start of incoming.keys()) {
    const chain = new Set();
    let node = start;
    while (incoming.has(node) && !visited.has(node)) {
      if (chain.has(node)) { note('canonical-referral-cycle'); break; }
      chain.add(node);
      node = incoming.get(node);
    }
    for (const id of chain) visited.add(id);
  }
  return Object.keys(blockers).length ? { report: block('source', blockers), rows: null } : {
    report: { result: 'referral-rows-planned-only', count: rows.length, blockers: {} },
    rows: rows.sort((a, b) => a.id - b.id),
  };
}

const timestamps = `to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
  to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at`;
const targetSelect = `SELECT id, referrer_id, referred_id, level, ${timestamps}
  FROM public.referrals ORDER BY id LIMIT $1`;

function exactRows(actual, expected) {
  return actual.length === expected.length && actual.every((row, i) =>
    Object.keys(expected[i]).every(key => row[key] === expected[i][key]));
}

const rewardSelect = `SELECT id, referrer_id, referral_id, subscription_id, payment_key, type::text,
  amount::text, ${timestamps}, to_char(reversed_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS reversed_at
  FROM public.referral_rewards ORDER BY id LIMIT $1`;

async function planRewards(client, referralRows, { maxRows, allowUnlinkedHistorical }) {
  const { rows: rewards } = await client.query(`
    SELECT id, user_id, referral_id, amount::text, type::text, state::text, is_issued,
      source_transaction_id, origin_referral_id, target_subscription_id, level::text,
      refund_detected_at IS NOT NULL AS refund_flag,
      to_char(issued_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS issued_at, ${timestamps}
    FROM legacy.referral_rewards LIMIT $1
  `, [maxRows + 1]);
  if (rewards.length > maxRows) return { report: one('source', 'reward-row-cap-exceeded'), rows: null };
  // Only requested references are queried. No webhook, keys for external
  // providers, balances, or account contact details are retrieved.
  const ids = key => [...new Set(rewards.map(r => r[key]).filter(n => n !== null))];
  const wantedTransactions = ids('source_transaction_id');
  const { rows: sourceTransactions } = await client.query(
    'SELECT id, payment_id::text, status::text FROM legacy.transactions WHERE id=ANY($1::int[]) LIMIT $2',
    [wantedTransactions, maxRows + 1],
  );
  const { rows: targetTransactions } = await client.query(
    'SELECT id, idempotency_key, status::text FROM public.transactions WHERE id=ANY($1::int[]) LIMIT $2',
    [wantedTransactions, maxRows + 1],
  );
  const { rows: users } = await client.query('SELECT id FROM public.users WHERE id=ANY($1::int[]) LIMIT $2',
    [ids('user_id'), maxRows + 1]);
  const { rows: subscriptions } = await client.query('SELECT id FROM public.subscriptions WHERE id=ANY($1::int[]) LIMIT $2',
    [ids('target_subscription_id'), maxRows + 1]);
  if ([sourceTransactions, targetTransactions, users, subscriptions].some(r => r.length > maxRows)) {
    return { report: one('source', 'reward-reference-cap-exceeded'), rows: null };
  }
  return planIssuedRewardHistory({
    rewards: rewards.map(r => ({ ...r, refund_detected_at: r.refund_flag === false ? null : 'present' })),
    sourceTransactions, targetTransactions, targetUserIds: users.map(r => r.id),
    projectedReferralIds: referralRows.map(r => r.id), targetSubscriptionIds: subscriptions.map(r => r.id),
    allowUnlinkedHistorical,
  });
}

async function writeRewardRehearsal(client, rewardPlan, existing, maxRows) {
  if (!existing.length && rewardPlan.rows.length) {
    await client.query(`
      INSERT INTO public.referral_rewards(id, referrer_id, referral_id, subscription_id, payment_key,
        type, amount, created_at, updated_at, reversed_at)
      SELECT id, referrer_id, referral_id, subscription_id, payment_key,
        type, amount, created_at, updated_at, reversed_at
      FROM jsonb_populate_recordset(NULL::public.referral_rewards, $1::jsonb)
    `, [JSON.stringify(rewardPlan.rows)]);
  }
  const { rows: rewards } = await client.query(rewardSelect, [maxRows + 1]);
  if (!exactRows(rewards, rewardPlan.rows)) return one('target', 'reward-insert-roundtrip-mismatch');
  // Explicit pg_temp only: this is not a permanent archive, active queue, or
  // shape that a production worker could observe. It dies with ROLLBACK.
  await client.query(`
    CREATE TEMP TABLE cleanpay_referral_provenance (
      id integer PRIMARY KEY, issued_at timestamptz NOT NULL,
      source_transaction_id integer, origin_referral_id integer, level text
    ) ON COMMIT DROP
  `);
  if (rewardPlan.provenance.length) {
    await client.query(`
      INSERT INTO pg_temp.cleanpay_referral_provenance
      SELECT id, issued_at, source_transaction_id, origin_referral_id, level
      FROM jsonb_to_recordset($1::jsonb) AS details(id integer, issued_at timestamptz,
        source_transaction_id integer, origin_referral_id integer, level text)
    `, [JSON.stringify(rewardPlan.provenance)]);
  }
  const { rows: provenance } = await client.query(`
    SELECT id, to_char(issued_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS issued_at,
      source_transaction_id, origin_referral_id, level
    FROM pg_temp.cleanpay_referral_provenance ORDER BY id LIMIT $1
  `, [maxRows + 1]);
  if (!exactRows(provenance, rewardPlan.provenance)) return one('target', 'reward-provenance-roundtrip-mismatch');
  return null;
}

// No CLI and no commit path. Pass only a dedicated connection to an isolated
// 0064/1058 fixture database. Optionally exercises historic reward rows and a
// temporary provenance archive; no balance change, queue, or sequence update.
export async function rehearseReferralInsert(client, { maxRows = CAP, includeIssuedHistory = false, allowUnlinkedHistorical = false } = {}) {
  if (typeof includeIssuedHistory !== 'boolean' || typeof allowUnlinkedHistorical !== 'boolean') throw new TypeError('Invalid rehearsal option');
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid row cap');
  await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query('SET LOCAL row_security = off');
    const { rows: schema } = await client.query(`
      SELECT n.nspname AS ns,c.relname AS relation
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('legacy','public') AND c.relkind='r' AND c.relpersistence='p'
        AND c.relname IN ('alembic_version','users','referrals','referral_rewards','transactions','subscriptions')
    `);
    for (const [name, expected] of [['legacy', '0064'], ['public', '1058']]) {
      const stage = name === 'legacy' ? 'source' : 'target';
      const tables = ['alembic_version','users','referrals'];
      if (includeIssuedHistory) tables.push('referral_rewards','transactions');
      if (includeIssuedHistory && name === 'public') tables.push('subscriptions');
      if (!tables.every(table => schema.some(row => row.ns === name && row.relation === table))) {
        return one(stage, 'expected-staging-tables');
      }
      const { rows: versions } = await client.query(`SELECT version_num FROM ${name}.alembic_version LIMIT 2`);
      if (versions.length !== 1 || versions[0].version_num !== expected) return one(stage, 'unexpected-staging-revision');
    }
    await client.query(includeIssuedHistory
      ? 'LOCK TABLE public.referrals, public.referral_rewards IN SHARE ROW EXCLUSIVE MODE'
      : 'LOCK TABLE public.referrals IN SHARE ROW EXCLUSIVE MODE');
    const writeTargets = includeIssuedHistory ? ['public.referrals','public.referral_rewards'] : ['public.referrals'];
    // Do not exercise potentially side-effecting target triggers or rules.
    const { rows: hooks } = await client.query(`
      SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=ANY($1::regclass[])
        AND NOT tgisinternal AND tgenabled <> 'D') OR EXISTS (
        SELECT 1 FROM pg_rewrite WHERE ev_class=ANY($1::regclass[]) AND ev_enabled <> 'D'
      ) AS present
    `, [writeTargets]);
    if (hooks[0].present) return one('target', includeIssuedHistory ? 'unexpected-referral-or-reward-write-hooks' : 'unexpected-referral-write-hooks');

    const { rows: sourceUsers } = await client.query('SELECT id, merged_into_user_id FROM legacy.users LIMIT $1', [maxRows + 1]);
    const { rows: sourceReferrals } = await client.query(`SELECT id, referrer_id, referred_id, level::text, ${timestamps}
      FROM legacy.referrals LIMIT $1`, [maxRows + 1]);
    const plan = planReferralRows(sourceUsers, sourceReferrals, { maxRows });
    if (!plan.rows) return plan.report;
    const required = new Set(plan.rows.flatMap(row => [row.referrer_id, row.referred_id]));
    const { rows: targetUsers } = await client.query('SELECT id FROM public.users WHERE id=ANY($1::int[])', [[...required]]);
    if (targetUsers.length !== required.size || targetUsers.some(r => !required.has(r.id))) {
      return one('target', 'missing-canonical-target-users');
    }

    const { rows: existing } = await client.query(targetSelect, [maxRows + 1]);
    if (existing.length && !exactRows(existing, plan.rows)) return one('target', 'referral-target-not-empty-or-identical');
    if (existing.length && !includeIssuedHistory) {
      return { result: 'referral-rows-already-match-only', count: plan.rows.length, blockers: {} };
    }
    let rewardPlan, existingRewards;
    if (includeIssuedHistory) {
      rewardPlan = await planRewards(client, plan.rows, { maxRows, allowUnlinkedHistorical });
      if (!rewardPlan.rows) return rewardPlan.report.stage ? rewardPlan.report : block('source', rewardPlan.report.blockers);
      ({ rows: existingRewards } = await client.query(rewardSelect, [maxRows + 1]));
      if (existingRewards.length && !exactRows(existingRewards, rewardPlan.rows)) {
        return one('target', 'reward-target-not-empty-or-identical');
      }
    }
    if (!existing.length && plan.rows.length) {
      await client.query(`
        INSERT INTO public.referrals(id, referrer_id, referred_id, level, created_at, updated_at)
        SELECT id, referrer_id, referred_id, level, created_at, updated_at
        FROM jsonb_to_recordset($1::jsonb) AS batch(id integer, referrer_id integer,
          referred_id integer, level smallint, created_at timestamptz, updated_at timestamptz)
      `, [JSON.stringify(plan.rows)]);
    }
    const { rows: applied } = await client.query(targetSelect, [maxRows + 1]);
    if (!exactRows(applied, plan.rows)) return one('target', 'insert-roundtrip-mismatch');
    if (includeIssuedHistory) {
      const problem = await writeRewardRehearsal(client, rewardPlan, existingRewards, maxRows);
      if (problem) return problem;
      return { result: 'referral-and-reward-rehearsed-and-rolled-back',
        referralCount: plan.rows.length, rewardCount: rewardPlan.rows.length,
        provenanceCount: rewardPlan.provenance.length, blockers: {} };
    }
    return { result: 'referral-insert-rehearsed-and-rolled-back', count: plan.rows.length, blockers: {} };
  } finally {
    await client.query('ROLLBACK');
  }
}
