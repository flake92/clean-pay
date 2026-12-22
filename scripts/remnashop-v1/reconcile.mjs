// Compare a migrated staging database (legacy + public), BEFORE enabling writers.
const projections = {
  users: `
    SELECT count(*) FILTER (WHERE a.id IS NULL)::text AS extra,
           count(*) FILTER (WHERE b.id IS NULL)::text AS missing,
           count(*) FILTER (WHERE a.id IS NOT NULL AND b.id IS NOT NULL AND (
             a.telegram_id IS DISTINCT FROM b.telegram_id OR
             lower(btrim(a.email)) IS DISTINCT FROM lower(btrim(b.email))
           ))::text AS changed
    FROM legacy.users a FULL JOIN public.users b USING (id)
  `,
  subscriptions: `
    SELECT count(*) FILTER (WHERE a.id IS NULL)::text AS extra,
           count(*) FILTER (WHERE b.id IS NULL)::text AS missing,
           count(*) FILTER (WHERE a.id IS NOT NULL AND b.id IS NOT NULL AND (
             a.user_id IS DISTINCT FROM b.user_id OR
             a.expire_at IS DISTINCT FROM b.expire_at OR
             a.status::text IS DISTINCT FROM b.status::text
           ))::text AS changed
    FROM legacy.subscriptions a FULL JOIN public.subscriptions b USING (id)
  `,
  transactions: `
    SELECT count(*) FILTER (WHERE a.id IS NULL)::text AS extra,
           count(*) FILTER (WHERE b.id IS NULL)::text AS missing,
           count(*) FILTER (WHERE a.id IS NOT NULL AND b.id IS NOT NULL AND (
             a.user_id IS DISTINCT FROM b.user_id OR
             a.payment_id::text IS DISTINCT FROM b.idempotency_key OR
             CASE a.status::text WHEN 'COMPLETED' THEN 'PAID' ELSE a.status::text END
               IS DISTINCT FROM b.status::text OR
             a.currency::text IS DISTINCT FROM b.currency::text OR
             (a.pricing->>'final_amount')::numeric IS DISTINCT FROM b.final_price OR
             a.gateway_type::text IS DISTINCT FROM b.gateway_type::text OR
             a.purchase_type::text IS DISTINCT FROM b.purchase_type::text OR
             a.is_test IS DISTINCT FROM b.is_test
           ))::text AS changed
    FROM legacy.transactions a FULL JOIN public.transactions b USING (id)
  `,
};

export async function reconcile(client) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    const target = (await client.query('SELECT version_num FROM public.alembic_version LIMIT 2')).rows;
    if (target.length !== 1 || target[0].version_num !== '1058') {
      return { result: 'blocked', blockers: ['unexpected-v1.1.1-target-revision'] };
    }
    const comparison = {};
    for (const [table, sql] of Object.entries(projections)) {
      comparison[table] = (await client.query(sql)).rows[0];
    }
    // Even deliberate changes (e.g. panel reconciled expiry) require separate
    // review: the gate never automatically accepts a non-zero difference.
    const blockers = Object.entries(comparison)
      .filter(([, counts]) => Object.values(counts).some((n) => n !== '0'))
      .map(([table]) => table);
    return {
      result: blockers.length ? 'blocked' : 'core-parity-only',
      comparison, blockers,
      notVerified: ['credentials', 'panel-user-id-mapping', 'provider-webhooks',
        'in-flight-work', 'fork-only-state', 'runtime-behavior', 'rollback'],
    };
  } finally {
    await client.query('ROLLBACK');
  }
}
