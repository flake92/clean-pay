// Strict historical economics. No IO, lookup, provider operations, or
// permission to apply a migration. Evidence is verified by an operator before
// invoking this model; this only checks binding and exact arithmetic.
const maxMinor = 9_999_999_999n;
const currencies = new Set(['USD','RUB','XTR']);
const payUuid = v => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(v);
const instant = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,19) === v.slice(0,19);
const id = v => Number.isInteger(v) && v > 0 && v <= 2_147_483_647;
const amount = v => typeof v === 'string' && /^(?:0|[1-9][0-9]{0,7})\.[0-9]{2}$/u.test(v)
  ? BigInt(v.replace('.', '')) : null;
const intString = v => typeof v === 'string' && /^[1-9][0-9]{0,17}$/u.test(v);
const samePayment = (row, proof) => payUuid(proof?.paymentId) && proof.paymentId.toLowerCase() === row.paymentId.toLowerCase();
const reject = code => ({ result: 'blocked', blockers: [code] });
function halfEven(n, d) {
  const lower = n / d, twice = 2n * (n % d);
  return twice > d || (twice === d && lower % 2n === 1n) ? lower + 1n : lower;
}
const text = cents => (cents / 100n).toString() + '.' + (cents % 100n).toString().padStart(2, '0');

export function projectHistoricalEconomics(row, { discountEvidence, fxEvidence } = {}) {
  if (!row || !payUuid(row.paymentId) || !currencies.has(row.currency) || !currencies.has(row.anchorCurrency)
    || !instant(row.paidAt) || !Number.isInteger(row.discountPercent) || row.discountPercent < 0 || row.discountPercent > 100) {
    return reject('invalid-economics-input');
  }
  const base = amount(row.basePrice), final = amount(row.finalPrice);
  if (base === null || final === null) return reject('amount-not-exactly-representable');
  if (base === 0n || final === 0n || row.discountPercent === 100) return reject('free-order-needs-separate-disposition');
  let kind = 'NONE', promoId = null, fromPromo = false;
  if (row.discountPercent > 0) {
    if (!samePayment(row, discountEvidence) || discountEvidence.percent !== row.discountPercent
      || !['PERSONAL','PURCHASE'].includes(discountEvidence.source)) return reject('discount-source-evidence-required');
    if (typeof discountEvidence.fromPromocode !== 'boolean'
      || (discountEvidence.fromPromocode ? discountEvidence.source !== 'PURCHASE' || !id(discountEvidence.promocodeId)
        : discountEvidence.promocodeId !== null)) return reject('discount-promocode-evidence-invalid');
    kind = discountEvidence.source;
    promoId = discountEvidence.promocodeId;
    fromPromo = discountEvidence.fromPromocode;
  } else if (discountEvidence !== undefined) return reject('unexpected-discount-evidence');
  // No re-pricing: this is only an integrity cross-check using pinned 0064
  // rules (RUB/XTR truncate to whole units; USD half-even to cents).
  const discounted = base * BigInt(100-row.discountPercent);
  let expected = row.currency === 'USD' ? halfEven(discounted, 100n) : (discounted / 10_000n) * 100n;
  const minimum = row.currency === 'USD' ? 1n : 100n;
  if (expected < minimum) expected = minimum;
  if (expected !== final) return reject('historical-amount-disagrees-with-source-rules');
  if (row.discountPercent > 0 && base === final) return reject('ineffective-discount-percent');

  let anchorBase = base, anchorFinal = final;
  if (row.currency !== row.anchorCurrency) {
    if (!samePayment(row, fxEvidence) || fxEvidence.sourceCurrency !== row.currency
      || fxEvidence.targetCurrency !== row.anchorCurrency || fxEvidence.observedAt !== row.paidAt
      || fxEvidence.convention !== 'anchor-per-source' || !intString(fxEvidence.numerator) || !intString(fxEvidence.denominator)) {
      return reject('historical-fx-evidence-required');
    }
    const n = BigInt(fxEvidence.numerator), d = BigInt(fxEvidence.denominator);
    anchorBase = halfEven(base * n, d);
    anchorFinal = halfEven(final * n, d);
    if (anchorBase > maxMinor || anchorFinal > maxMinor) return reject('anchor-amount-not-exactly-representable');
  } else if (fxEvidence !== undefined) return reject('unexpected-fx-evidence');

  return { result: 'historical-economics-only', blockers: [], values: {
    base_price: row.basePrice, final_price: row.finalPrice, discount_percent: row.discountPercent,
    discount_source: kind, discount_from_promocode: fromPromo, discount_promocode_id: promoId,
    anchor_base_price: text(anchorBase), anchor_final_price: text(anchorFinal), anchor_unrated: false,
  } };
}
