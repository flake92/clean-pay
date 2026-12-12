// For a restored v1.1.1 staging copy, before starting any writers. Pass a
// successful in-memory mapping result; never log the mapping or export it.
export async function verifyProviderTarget(client, mapping) {
  if (mapping?.result !== 'mapping-check-only' || !Array.isArray(mapping.mappings)) {
    return { result: 'blocked', blockers: { 'source-mapping-not-verified': 1 } };
  }
  if (mapping.mappings.length > 100_000) {
    return { result: 'blocked', blockers: { 'mapping-cap-exceeded': 1 } };
  }
  const aliases = new Set();
  const external = new Set();
  for (const m of mapping.mappings) {
    if (!m || typeof m.gateway !== 'string' || typeof m.externalPaymentId !== 'string' ||
        typeof m.idempotencyKey !== 'string' || !m.gateway || !m.externalPaymentId ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(m.idempotencyKey)) {
      return { result: 'blocked', blockers: { 'invalid-source-mapping': 1 } };
    }
    const k = JSON.stringify([m.gateway, m.externalPaymentId]);
    if (aliases.has(m.idempotencyKey) || external.has(k)) {
      return { result: 'blocked', blockers: { 'duplicate-source-mapping': 1 } };
    }
    aliases.add(m.idempotencyKey);
    external.add(k);
  }
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    const { rows: version } = await client.query('SELECT version_num FROM public.alembic_version LIMIT 2');
    if (version.length !== 1 || version[0].version_num !== '1058') {
      return { result: 'blocked', blockers: { 'unexpected-v1.1.1-target-revision': 1 } };
    }
    const counts = { missing: 0, gatewayMismatch: 0, externalIdMismatch: 0, externalIdCollision: 0 };
    for (let start = 0; start < mapping.mappings.length; start += 1000) {
      const records = mapping.mappings.slice(start, start + 1000).map((m) => ({
        alias: m.idempotencyKey, gateway: m.gateway, external_id: m.externalPaymentId,
      }));
      const { rows: [batch] } = await client.query(`
        WITH expected AS (
          SELECT * FROM jsonb_to_recordset($1::jsonb) AS e(alias text, gateway text, external_id text)
        )
        SELECT count(*) FILTER (WHERE t.id IS NULL)::int AS missing,
               count(*) FILTER (WHERE t.id IS NOT NULL AND t.gateway_type::text IS DISTINCT FROM e.gateway)::int AS "gatewayMismatch",
               count(*) FILTER (WHERE t.id IS NOT NULL AND t.external_payment_id IS DISTINCT FROM e.external_id)::int AS "externalIdMismatch",
               count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM public.transactions other
                 WHERE other.gateway_type::text = e.gateway AND other.external_payment_id = e.external_id
                   AND other.idempotency_key IS DISTINCT FROM e.alias
               ))::int AS "externalIdCollision"
        FROM expected e LEFT JOIN public.transactions t ON t.idempotency_key = e.alias
      `, [JSON.stringify(records)]);
      for (const field of Object.keys(counts)) counts[field] += batch[field];
    }
    return { result: Object.values(counts).some((n) => n > 0) ? 'blocked' : 'provider-target-parity-only',
      expected: mapping.mappings.length, counts };
  } finally {
    await client.query('ROLLBACK');
  }
}
