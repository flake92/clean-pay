import { projectPayment } from './project-payment.mjs';
import { mapProviderPayments } from './map-provider-payments.mjs';
import { projectHistoricalEconomics } from './project-historical-economics.mjs';

const CAP = 25_000;
const id = n => Number.isInteger(n) && n > 0 && n <= 2_147_483_647;
const count = n => Number.isInteger(n) && n >= 0 && n <= 2_147_483_647;
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(v);
const safeText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v);
const accountLabel = v => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/u.test(v);
const blocked = blockers => ({ report: { result: 'blocked', blockers }, rows: null, provenance: null });

function utc(value) {
  if (typeof value !== 'string' || value.length > 27) return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/u.exec(value);
  if (!match) return null;
  const d = new Date(value);
  if (!Number.isFinite(d.valueOf()) || d.toISOString().slice(0, 19) !== match[1]) return null;
  return match[1] + '.' + (match[2] ?? '').padEnd(6, '0') + 'Z';
}

function planSnapshot(old, plan, history) {
  if (!old || !plan || !id(old.id) || old.id !== plan.id || old.name !== plan.name || !safeText(plan.name, 255)
    || !safeText(plan.public_code, 64) || !count(old.duration) || !count(old.traffic_limit) || !count(old.device_limit)
    || !safeText(old.traffic_limit_strategy, 32) || old.is_trial !== false
    || !Array.isArray(old.internal_squads) || old.internal_squads.length > 128 || !old.internal_squads.every(uuid)
    || !(old.external_squad === null || uuid(old.external_squad))
    || !(old.tag === null || safeText(old.tag, 64))) return null;
  return { plan_id: old.id, public_code: plan.public_code, name: plan.name,
    price_paid: history.finalPrice, currency: history.currency, duration_days: old.duration,
    traffic_limit: old.traffic_limit, device_limit: old.device_limit, traffic_limit_strategy: old.traffic_limit_strategy,
    is_trial: false, internal_squads: [...old.internal_squads], external_squad: old.external_squad, tag: old.tag };
}

// First supported 1058 ledger slice, not an importer. Input evidence is
// separately normalized and verified by a staging operator; never authenticate
// evidence here, contact a provider, restore a grant, or enqueue any work.
export function planHistoricalTransactionRows({ source, evidence, checkoutFacts, targetPlans,
  targetUsers, targetSubscriptions, anchorCurrency } = {}) {
  const datasets = [source, evidence, checkoutFacts, targetPlans, targetUsers, targetSubscriptions];
  if (!datasets.every(rows => Array.isArray(rows) && rows.length <= CAP)
    || !['USD','RUB','XTR'].includes(anchorCurrency)) return blocked({ 'payment-input-missing-or-over-cap': 1 });
  const result = mapProviderPayments(source, evidence);
  if (result.result === 'blocked') return blocked(result.report.blockers);
  const external = new Map(result.mappings.map(m => [m.legacyId, m]));
  const paymentProof = new Map(evidence.map(e => [e.legacyPaymentUuid.toLowerCase(), e]));
  const blockers = {};
  const note = name => { blockers[name] = (blockers[name] ?? 0) + 1; };
  function unique(rows, key, check, reason) {
    const map = new Map();
    for (const row of rows) {
      if (!row || !check(row) || map.has(key(row))) note(reason);
      else map.set(key(row), row);
    }
    return map;
  }
  const facts = unique(checkoutFacts, r => r.id, r => id(r.id) && uuid(r.payment_id), 'invalid-checkout-facts');
  const plans = unique(targetPlans, r => r.id, r => id(r.id), 'invalid-target-plan');
  const users = unique(targetUsers, r => r.id, r => id(r.id), 'invalid-target-user');
  const subscriptions = unique(targetSubscriptions, r => r.id, r => id(r.id) && id(r.user_id), 'invalid-target-subscription');
  if (Object.keys(blockers).length) return blocked(blockers);

  const used = new Set(), rows = [], provenance = [];
  for (const row of source) {
    const { history: h } = projectPayment(row);
    const f = facts.get(h.legacyId);
    if (!f || f.payment_id.toLowerCase() !== h.idempotencyKey) { note('checkout-facts-not-bound'); continue; }
    used.add(h.legacyId);
    if (h.test || !['PAID','REFUNDED'].includes(h.v1Status) || !['NEW','RENEW'].includes(h.purchaseType)) {
      note('payment-outside-supported-ledger-slice'); continue;
    }
    const p = paymentProof.get(h.idempotencyKey);
    const m = external.get(h.legacyId);
    if (!p || m?.source !== 'provider-statement-input' || !(p.gatewayAccount === null || accountLabel(p.gatewayAccount))) {
      note('explicit-provider-and-account-evidence-required'); continue;
    }
    const created = utc(row.created_at), updated = utc(row.updated_at);
    const paid = utc(p.paidAt), expires = utc(f.expiresAt);
    const fulfilled = utc(h.fulfillmentCompletedAt);
    const refunded = h.v1Status === 'REFUNDED' ? utc(p.refundedAt) : null;
    if (!created || !updated || !paid || !expires || updated < created || paid < created || expires < created
      || (h.v1Status === 'PAID' && (!fulfilled || paid > fulfilled || fulfilled > updated || p.refundedAt != null))
      || (h.v1Status === 'REFUNDED' && (!refunded || refunded < paid))) {
      note('payment-event-timeline-unverified'); continue;
    }
    const noEconomicsChange = h.currency === anchorCurrency && h.basePrice === h.finalPrice
      && h.finalPrice !== '0.00' && row.pricing_discount_percent === 0
      && f.discountEvidence === undefined && f.fxEvidence === undefined;
    let economics;
    if (noEconomicsChange) {
      // Preserve the already-verified same-currency, no-discount narrow slice.
      economics = { base_price: h.basePrice, final_price: h.finalPrice, discount_percent: 0,
        discount_source: 'NONE', discount_from_promocode: false, discount_promocode_id: null,
        anchor_base_price: h.basePrice, anchor_final_price: h.finalPrice, anchor_unrated: false };
    } else {
      const result = projectHistoricalEconomics({
        paymentId: h.idempotencyKey, paidAt: paid, currency: h.currency, anchorCurrency,
        basePrice: h.basePrice, finalPrice: h.finalPrice, discountPercent: row.pricing_discount_percent,
      }, { discountEvidence: f.discountEvidence, fxEvidence: f.fxEvidence });
      if (result.result === 'blocked') { for (const reason of result.blockers) note(reason); continue; }
      economics = result.values;
    }
    if (h.v1Status === 'REFUNDED' && economics.discount_source === 'PURCHASE') {
      note('refund-purchase-discount-disposition-required'); continue;
    }
    if (!users.has(h.userId) || !['CABINET','BOT'].includes(f.channel)) { note('historical-owner-or-channel-unverified'); continue; }
    const snapshot = planSnapshot(row.plan_snapshot, plans.get(row.plan_snapshot?.id), h);
    if (!snapshot) { note('target-plan-snapshot-unverified'); continue; }

    let targetId = null, fulfilledId = null;
    if (h.v1Status === 'PAID') {
      // The 0064 transaction table does not have subscription IDs. Separate
      // fulfillment evidence must identify an already existing target row.
      fulfilledId = f.fulfilledSubscriptionId;
      targetId = f.targetSubscriptionId;
      if (!id(fulfilledId) || subscriptions.get(fulfilledId)?.user_id !== h.userId
        || utc(f.fulfilledAt) !== fulfilled
        || (h.purchaseType === 'NEW' && targetId !== null) || (h.purchaseType === 'RENEW' && targetId !== fulfilledId)) {
        note('fulfillment-link-independent-evidence-required'); continue;
      }
    } else if (h.fulfillmentStatus !== 'NOT_STARTED' || f.fulfilledSubscriptionId !== null
      || f.targetSubscriptionId !== null || f.fulfilledAt !== null) {
      note('refund-entitlement-reversal-needs-disposition'); continue;
    }

    rows.push({ id: h.legacyId, user_id: h.userId, plan_id: snapshot.plan_id, plan_snapshot: snapshot,
      duration_days: snapshot.duration_days, currency: h.currency, purchase_type: h.purchaseType, channel: f.channel,
      target_subscription_id: targetId, fulfilled_subscription_id: fulfilledId, gateway_type: h.gateway,
      gateway_account: p.gatewayAccount, external_payment_id: m.externalPaymentId, status: h.v1Status,
      ...economics, idempotency_key: h.idempotencyKey,
      expires_at: expires, fulfilled_at: fulfilled, paid_at: paid, is_test: false, is_recurring: false,
      created_at: created, updated_at: updated });
    provenance.push({ id: h.legacyId, fulfilled_at: fulfilled, refunded_at: refunded,
      refund_reference: refunded ? p.refundReference : null,
      anchor_currency: anchorCurrency, historical_fx: f.fxEvidence ? {
        observed_at: f.fxEvidence.observedAt, numerator: f.fxEvidence.numerator,
        denominator: f.fxEvidence.denominator, convention: f.fxEvidence.convention,
      } : null,
      discount_provenance: f.discountEvidence ? {
        source: economics.discount_source, percent: economics.discount_percent, promocode_id: economics.discount_promocode_id,
      } : null });
  }
  for (const key of facts.keys()) if (!used.has(key)) note('unmatched-checkout-facts');
  if (Object.keys(blockers).length) return blocked(blockers);
  return { report: { result: 'historical-transaction-projection-only', count: rows.length, blockers: {} },
    rows: rows.sort((a,b) => a.id-b.id), provenance: provenance.sort((a,b) => a.id-b.id) };
}
