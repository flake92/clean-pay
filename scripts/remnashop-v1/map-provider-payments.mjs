import { projectPayment } from './project-payment.mjs';

// This input is PREPARED from an independently verified, read-only provider
// statement in staging. This module checks consistency, never authenticity.
// Do not feed webhook bodies, queued jobs, operator guesses or merchant secrets.
const validExternalId = (id) => typeof id === 'string' && id.length > 0 &&
  id.length <= 256 && id.trim() === id && !/[\s\u0000-\u001f\u007f]/u.test(id);
const key = (...parts) => JSON.stringify(parts);

export function mapProviderPayments(legacyRows, providerEvidence) {
  if (!Array.isArray(legacyRows) || !Array.isArray(providerEvidence)) {
    throw new TypeError('Expected arrays of source rows and normalized provider evidence');
  }
  const totals = new Map();
  const record = (error) => totals.set(error, (totals.get(error) ?? 0) + 1);
  const evidenceByAlias = new Map();
  for (const row of providerEvidence) {
    if (!row || typeof row.legacyPaymentUuid !== 'string' ||
        typeof row.gateway !== 'string' || typeof row.test !== 'boolean' ||
        !validExternalId(row.providerPaymentId)) {
      record('invalid-provider-evidence');
      continue;
    }
    const alias = row.legacyPaymentUuid.toLowerCase();
    if (evidenceByAlias.has(alias)) record('duplicate-provider-evidence');
    else evidenceByAlias.set(alias, row);
  }
  const ids = new Set();
  const aliases = new Set();
  const usedEvidence = new Set();
  const targetIds = new Set();
  const mappings = [];
  for (const row of legacyRows) {
    const projected = projectPayment(row);
    if (!projected.history) {
      for (const blocker of projected.blockers) record(blocker);
      continue;
    }
    const h = projected.history;
    const alias = h.idempotencyKey;
    if (ids.has(h.legacyId)) record('duplicate-source-id');
    if (aliases.has(alias)) record('duplicate-payment-uuid');
    ids.add(h.legacyId);
    aliases.add(alias);
    for (const blocker of projected.blockers) {
      if (blocker !== 'refund-needs-provider-reconciliation') record(blocker);
    }

    const evidence = evidenceByAlias.get(alias);
    if (evidence) usedEvidence.add(alias);
    let externalId = null;
    if (evidence) {
      // Imported evidence must use exact two-decimal strings; never accept
      // net or fee-adjusted totals in place of a gross transaction amount.
      const expectedStatus = h.v1Status === 'PAID' ? 'PAID'
        : h.v1Status === 'REFUNDED' ? 'REFUNDED' : h.v1Status;
      if (evidence.gateway !== h.gateway || evidence.test !== h.test ||
          evidence.currency !== h.currency || evidence.grossAmount !== h.finalPrice ||
          evidence.status !== expectedStatus) {
        record('provider-evidence-mismatch');
      } else {
        externalId = evidence.providerPaymentId;
        if (h.gateway === 'YOOKASSA' && externalId.toLowerCase() !== alias) {
          record('yookassa-identity-mismatch');
        }
      }
    } else if (h.gateway === 'YOOKASSA' && h.v1Status === 'PAID') {
      // Old create/payment lookup uses YooKassa's response id as payment_id.
      // This only establishes the identifier; it does not verify settlement.
      externalId = alias;
    }

    if (h.v1Status === 'REFUNDED') {
      // A callback's status alone is not evidence of a full refund; require a
      // normalized, separate refund total for exactly this source payment.
      if (!externalId || !evidence || !validExternalId(evidence.refundReference) ||
          evidence.refundReference === externalId || evidence.refundedAmount !== h.finalPrice) {
        record('refund-needs-provider-reconciliation');
      }
    } else if (evidence && (evidence.refundReference != null || evidence.refundedAmount != null)) {
      record('unexpected-refund-evidence');
    } else if (h.v1Status === 'PAID' && !externalId) {
      record('missing-external-id-evidence');
    }

    if (externalId !== null) {
      const target = key(h.gateway, externalId);
      // Target uniqueness is (gateway_type, external_payment_id), not mode.
      if (targetIds.has(target)) record('duplicate-target-external-id');
      targetIds.add(target);
      mappings.push({
        legacyId: h.legacyId,
        idempotencyKey: alias,
        gateway: h.gateway,
        externalPaymentId: externalId,
        source: evidence ? 'provider-statement-input' : 'yookassa-source-identity',
      });
    }
  }
  for (const alias of evidenceByAlias.keys()) {
    if (!usedEvidence.has(alias)) record('unmatched-provider-evidence');
  }
  const report = {
    rowCount: legacyRows.length, mappingCount: mappings.length,
    blockers: Object.fromEntries([...totals].sort()),
  };
  return totals.size ? { result: 'blocked', report }
    : { result: 'mapping-check-only', report, mappings: mappings.sort((a, b) => a.legacyId - b.legacyId) };
}
