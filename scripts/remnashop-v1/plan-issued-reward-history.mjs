const CAP = 25_000;
const positiveId = n => Number.isInteger(n) && n > 0 && n <= 2_147_483_647;
const nullableId = n => n === null || positiveId(n);
const timestamp = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(s);
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(v);
const types = new Set(['POINTS','EXTRA_DAYS']);
const levels = new Set(['FIRST','SECOND']);
function integerAmount(value) {
  // Avoid Number coercion, floating point and any implicit target rounding.
  if (typeof value !== 'string' || value.length > 32 || !/^(?:0|[1-9][0-9]{0,11})(?:\.0+)?$/u.test(value)) return null;
  const amount = value.split('.', 1)[0];
  return amount !== '0' ? amount : null;
}

// Pure projection, no replay, no DB and no balance adjustment. A future
// importer must retain provenance separately: 1058 cannot store those fields.
export function planIssuedRewardHistory({ rewards, sourceTransactions, targetTransactions, targetUserIds,
  projectedReferralIds, targetSubscriptionIds, allowUnlinkedHistorical = false } = {}) {
  const block = blockers => ({ report: { result: 'blocked', blockers }, rows: null, provenance: null });
  if (![rewards, sourceTransactions, targetTransactions, targetUserIds, projectedReferralIds, targetSubscriptionIds]
    .every(value => Array.isArray(value) && value.length <= CAP) || typeof allowUnlinkedHistorical !== 'boolean') {
    return block({ 'reward-input-missing-or-over-cap': 1 });
  }
  const blockers = {};
  const note = name => { blockers[name] = (blockers[name] ?? 0) + 1; };
  const failed = () => Object.keys(blockers).length > 0;
  function setOfIds(ids, name) {
    const set = new Set();
    for (const id of ids) {
      if (!positiveId(id) || set.has(id)) note(name);
      else set.add(id);
    }
    return set;
  }
  function txIndex(list, uuidField, name) {
    const map = new Map(), keys = new Set();
    for (const row of list) {
      if (!row || !positiveId(row.id) || !uuid(row[uuidField]) || map.has(row.id) || keys.has(row[uuidField])) note(name);
      else { map.set(row.id, row); keys.add(row[uuidField]); }
    }
    return map;
  }
  const users = setOfIds(targetUserIds, 'invalid-target-user-set');
  const referrals = setOfIds(projectedReferralIds, 'invalid-projected-referral-set');
  const subscriptions = setOfIds(targetSubscriptionIds, 'invalid-target-subscription-set');
  const source = txIndex(sourceTransactions, 'payment_id', 'invalid-source-payment-evidence');
  const target = txIndex(targetTransactions, 'idempotency_key', 'invalid-target-payment-evidence');
  if (failed()) return block(blockers);
  const rows = [], provenance = [], ids = new Set(), keys = new Set();
  for (const row of rewards) {
    if (!row || !positiveId(row.id) || ids.has(row.id) || !positiveId(row.user_id) || !positiveId(row.referral_id)
      || !nullableId(row.origin_referral_id) || !nullableId(row.source_transaction_id)
      || !nullableId(row.target_subscription_id) || !(row.level === null || levels.has(row.level))
      || !types.has(row.type) || !timestamp(row.created_at) || !timestamp(row.updated_at)
      || row.updated_at < row.created_at || typeof row.is_issued !== 'boolean') {
      note('invalid-reward-history-row'); continue;
    }
    ids.add(row.id);
    if (row.state !== 'ISSUED' || !row.is_issued || !timestamp(row.issued_at)
      || row.issued_at < row.created_at || row.issued_at > row.updated_at || row.refund_detected_at !== null) {
      note('reward-state-needs-disposition'); continue;
    }
    if (!users.has(row.user_id) || !referrals.has(row.referral_id)
      || (row.origin_referral_id !== null && !referrals.has(row.origin_referral_id))
      || (row.target_subscription_id !== null && !subscriptions.has(row.target_subscription_id))) {
      note('reward-history-reference-missing'); continue;
    }
    const amount = integerAmount(row.amount);
    if (amount === null) { note('reward-amount-not-exact-target-integer'); continue; }
    let paymentKey;
    if (row.source_transaction_id === null) {
      if (!allowUnlinkedHistorical) { note('reward-unlinked-history-needs-approval'); continue; }
      // Same marker as pinned upstream, not an assertion that a payment existed.
      paymentKey = 'legacy:' + row.id;
    } else {
      const before = source.get(row.source_transaction_id), after = target.get(row.source_transaction_id);
      if (!before || !after || before.status !== 'COMPLETED' || after.status !== 'PAID'
        || before.payment_id !== after.idempotency_key) {
        note('reward-payment-link-unverified'); continue;
      }
      paymentKey = after.idempotency_key;
    }
    const key = paymentKey + ':' + row.referral_id;
    if (keys.has(key)) { note('target-reward-dedup-key-conflict'); continue; }
    keys.add(key);
    rows.push({ id: row.id, referrer_id: row.user_id, referral_id: row.referral_id,
      subscription_id: row.target_subscription_id, payment_key: paymentKey, type: row.type, amount,
      created_at: row.created_at, updated_at: row.updated_at, reversed_at: null });
    provenance.push({ id: row.id, issued_at: row.issued_at, source_transaction_id: row.source_transaction_id,
      origin_referral_id: row.origin_referral_id, level: row.level });
  }
  if (failed()) return block(blockers);
  return { report: { result: 'reward-ledger-projection-only', count: rows.length, blockers: {} },
    rows: rows.sort((a,b) => a.id - b.id), provenance: provenance.sort((a,b) => a.id - b.id) };
}
