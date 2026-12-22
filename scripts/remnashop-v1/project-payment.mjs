// Historical payment projection only: not an INSERT payload, outbox job,
// provider lookup or permission to replay a webhook.
const statuses = new Map([
  ['PENDING', 'PENDING'], ['COMPLETED', 'PAID'], ['CANCELED', 'CANCELED'],
  ['REFUNDED', 'REFUNDED'], ['FAILED', 'FAILED'],
]);
const fulfillmentStatuses = new Set(['NOT_STARTED', 'PROCESSING', 'SUCCEEDED', 'MANUAL_REQUIRED']);
const purchaseTypes = new Set(['NEW', 'RENEW', 'CHANGE', 'GIFT']);
const currencies = new Set(['USD', 'RUB', 'XTR']);
const gateways = new Set([
  'TELEGRAM_STARS', 'YOOKASSA', 'YOOMONEY', 'VALUTIX', 'CRYPTOMUS', 'HELEKET',
  'CRYPTOPAY', 'FREEKASSA', 'MULENPAY', 'PAYMASTER', 'PLATEGA', 'ROBOKASSA',
  'URLPAY', 'WATA', 'ROLLYPAY',
]);
const cancellationReasons = new Set(['PROVIDER', 'LOCAL_TIMEOUT', 'LEGACY_UNKNOWN']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const intId = (n) => Number.isInteger(n) && n > 0 && n <= 2_147_483_647;
const isoInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

function decimal(text) {
  // PostgreSQL Numeric(10,2). Accept only exactly representable nonnegative
  // values, including JSONB's trailing zeros. Never pass through a JS number.
  if (typeof text !== 'string' || !/^\d+(?:\.\d+)?$/.test(text)) return null;
  const [raw, fraction = ''] = text.split('.');
  const integral = raw.replace(/^0+(?=\d)/, '');
  if (integral.length > 8 || /[1-9]/.test(fraction.slice(2))) return null;
  return `${integral}.${fraction.slice(0, 2).padEnd(2, '0')}`;
}

function timestamp(value) {
  if (typeof value !== 'string' || !isoInstant.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 19) === value.slice(0, 19);
}

function validFulfillment(status, fulfillment) {
  if (fulfillment === 'NOT_STARTED') return ['PENDING', 'CANCELED', 'REFUNDED'].includes(status);
  if (fulfillment === 'PROCESSING' || fulfillment === 'SUCCEEDED') {
    return ['COMPLETED', 'REFUNDED'].includes(status);
  }
  return ['COMPLETED', 'FAILED', 'REFUNDED'].includes(status);
}

// Input contract: allowlisted columns read from 0064. base_price_text and
// final_price_text must come from pricing->>'original_amount' / ->>'final_amount'.
// Timestamp strings are UTC. Upstream paid_at is intentionally not inferred
// from fulfillment_completed_at: these are two different events.
export function projectPayment(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { blockers: ['invalid-row'] };
  const blockers = [];
  const base = decimal(row.base_price_text);
  const final = decimal(row.final_price_text);
  if (!intId(row.id) || !intId(row.user_id)) blockers.push('invalid-source-id');
  const validUuid = typeof row.payment_id === 'string' && uuid.test(row.payment_id);
  if (!validUuid) blockers.push('invalid-payment-uuid');
  if (!currencies.has(row.currency)) blockers.push('unsupported-currency');
  if (!gateways.has(row.gateway_type)) blockers.push('unsupported-gateway');
  if (typeof row.is_test !== 'boolean') blockers.push('invalid-test-flag');
  if (base === null || final === null) blockers.push('amount-not-exactly-representable');
  if (!statuses.has(row.status) || !fulfillmentStatuses.has(row.fulfillment_status) ||
      !validFulfillment(row.status, row.fulfillment_status)) blockers.push('invalid-payment-state');
  if (row.fulfillment_status === 'SUCCEEDED' ? !timestamp(row.fulfillment_completed_at)
    : row.fulfillment_completed_at !== null) blockers.push('invalid-fulfillment-timestamp');
  if (row.status === 'CANCELED' ? !cancellationReasons.has(row.cancellation_reason)
    : row.cancellation_reason !== null) blockers.push('invalid-cancellation-reason');
  if (!purchaseTypes.has(row.purchase_type)) blockers.push('unknown-purchase-type');
  if (blockers.length) return { blockers };

  // A held outcome is preserved for reconciliation, never reclassified as a
  // clean settled row. Do not emit an apply-ready dataset from a mixed batch.
  if (row.purchase_type === 'GIFT') blockers.push('gift-needs-fork-state');
  if (row.status === 'PENDING') blockers.push('payment-still-pending');
  if (['PROCESSING', 'MANUAL_REQUIRED'].includes(row.fulfillment_status)) {
    blockers.push('fulfillment-unresolved');
  }
  if (row.status === 'CANCELED' && row.cancellation_reason !== 'PROVIDER') {
    blockers.push('late-provider-payment-possible');
  }
  if (row.status === 'REFUNDED') blockers.push('refund-needs-provider-reconciliation');

  return {
    blockers,
    history: {
      legacyId: row.id,
      userId: row.user_id,
      idempotencyKey: row.payment_id.toLowerCase(),
      gateway: row.gateway_type,
      currency: row.currency,
      basePrice: base,
      finalPrice: final,
      legacyStatus: row.status,
      v1Status: statuses.get(row.status),
      fulfillmentStatus: row.fulfillment_status,
      fulfillmentCompletedAt: row.fulfillment_completed_at,
      cancellationReason: row.cancellation_reason,
      purchaseType: row.purchase_type,
      test: row.is_test,
    },
  };
}

export function projectPayments(rows) {
  if (!Array.isArray(rows)) throw new TypeError('Expected a payment row array');
  const ids = new Set();
  const uuids = new Set();
  const totals = new Map();
  const history = [];
  for (const row of rows) {
    const projected = projectPayment(row);
    const blockers = [...projected.blockers];
    if (intId(row?.id)) {
      if (ids.has(row.id)) blockers.push('duplicate-source-id');
      ids.add(row.id);
    }
    if (typeof row?.payment_id === 'string' && uuid.test(row.payment_id)) {
      const key = row.payment_id.toLowerCase();
      if (uuids.has(key)) blockers.push('duplicate-payment-uuid');
      uuids.add(key);
    }
    for (const blocker of blockers) totals.set(blocker, (totals.get(blocker) ?? 0) + 1);
    if (projected.history) history.push(projected.history);
  }
  const report = { inputCount: rows.length, blockers: Object.fromEntries([...totals].sort()) };
  return totals.size ? { result: 'blocked', report }
    : { result: 'history-only', report, history: history.sort((a, b) => a.legacyId - b.legacyId) };
}
