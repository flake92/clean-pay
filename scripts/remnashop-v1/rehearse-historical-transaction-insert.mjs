import { planHistoricalTransactionRows } from './plan-historical-transaction-rows.mjs';

const CAP = 25_000;
const blocked = reason => ({ result: 'blocked', stage: 'target', blockers: { [reason]: 1 } });
const monetary = ['base_price','final_price','anchor_base_price','anchor_final_price'];
const dates = ['created_at','updated_at','expires_at','paid_at','fulfilled_at'];
const cols = ['id','user_id','plan_id','plan_snapshot','duration_days','currency','purchase_type','channel',
  'target_subscription_id','fulfilled_subscription_id','gateway_type','gateway_account','external_payment_id','status',
  ...monetary,'anchor_unrated','discount_percent','discount_source','discount_from_promocode','discount_promocode_id','idempotency_key',...dates,'is_test','is_recurring'];
const columns = cols.join(', ');
const shape = `SELECT ${columns} FROM jsonb_populate_recordset(NULL::public.transactions, $1::jsonb)`;

// Fixture-only writer: no network client creation, no CLI, no COMMIT.
export async function rehearseHistoricalTransactionInsert(client, input) {
  const planned = planHistoricalTransactionRows(input);
  if (!planned.rows) return planned.report;
  await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query('SET LOCAL row_security = off');
    const promoUses = planned.rows.filter(r => r.discount_promocode_id !== null);
    const { rows: schema } = await client.query(`
      SELECT c.relname AS relation, a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      WHERE n.nspname='public' AND c.relkind='r' AND c.relpersistence='p'
        AND c.relname IN ('alembic_version','transactions','users','subscriptions','plans','promocodes','promocode_activations')
    `);
    const required = ['alembic_version','transactions','users','subscriptions','plans'];
    if (promoUses.length) required.push('promocodes','promocode_activations');
    if (!required.every(name => schema.some(r => r.relation === name))) {
      return blocked('expected-target-tables');
    }
    const { rows: version } = await client.query('SELECT version_num FROM public.alembic_version LIMIT 2');
    if (version.length !== 1 || version[0].version_num !== '1058') return blocked('unexpected-target-revision');
    const lookup = new Map(schema.filter(r => r.relation === 'transactions').map(r => [r.name, r.type]));
    if (!cols.every(k => lookup.has(k)) || !monetary.every(k => lookup.get(k) === 'numeric(10,2)')
      || !dates.every(k => lookup.get(k) === 'timestamp with time zone')
      || lookup.get('discount_percent') !== 'integer' || lookup.get('discount_promocode_id') !== 'integer'
      || lookup.get('discount_from_promocode') !== 'boolean'
      || lookup.get('discount_source') !== 'public.discountsource') return blocked('unexpected-transaction-column-shape');

    await client.query('LOCK TABLE public.transactions IN SHARE ROW EXCLUSIVE MODE');
    const { rows: hooks } = await client.query(`
      SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.transactions'::regclass
        AND NOT tgisinternal AND tgenabled <> 'D') OR EXISTS (
        SELECT 1 FROM pg_rewrite WHERE ev_class='public.transactions'::regclass AND ev_enabled <> 'D'
      ) AS present
    `);
    if (hooks[0].present) return blocked('unexpected-transaction-write-hooks');

    const userIds = [...new Set(planned.rows.map(r => r.user_id))];
    const planIds = [...new Set(planned.rows.map(r => r.plan_id))];
    const subIds = [...new Set(planned.rows.flatMap(r => [r.target_subscription_id, r.fulfilled_subscription_id])
      .filter(id => id !== null))];
    const users = await client.query('SELECT id FROM public.users WHERE id=ANY($1::int[]) LIMIT $2', [userIds, CAP + 1]);
    const plans = await client.query('SELECT id, name, public_code FROM public.plans WHERE id=ANY($1::int[]) LIMIT $2', [planIds, CAP + 1]);
    const subs = await client.query('SELECT id, user_id FROM public.subscriptions WHERE id=ANY($1::int[]) LIMIT $2', [subIds, CAP + 1]);
    if (users.rows.length !== userIds.length || plans.rows.length !== planIds.length || subs.rows.length !== subIds.length) {
      return blocked('missing-target-prerequisites');
    }
    const actualPlan = new Map(plans.rows.map(r => [r.id, r]));
    const owners = new Map(subs.rows.map(r => [r.id, r.user_id]));
    if (planned.rows.some(r => actualPlan.get(r.plan_id)?.name !== r.plan_snapshot.name
      || actualPlan.get(r.plan_id)?.public_code !== r.plan_snapshot.public_code
      || [r.target_subscription_id, r.fulfilled_subscription_id].some(id => id !== null && owners.get(id) !== r.user_id))) {
      return blocked('target-plan-or-entitlement-evidence-mismatch');
    }

    if (promoUses.length) {
      const evidence = promoUses.map(row => ({ id: row.discount_promocode_id, user_id: row.user_id,
        percent: row.discount_percent, paid_at: row.paid_at }));
      const { rows: check } = await client.query(`
        SELECT NOT EXISTS (
          SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS check_row(id integer,user_id integer,percent integer,paid_at timestamptz)
          WHERE NOT EXISTS (
            SELECT 1 FROM public.promocodes p JOIN public.promocode_activations a ON a.promocode_id=p.id
            WHERE p.id=check_row.id AND p.reward_type::text='PURCHASE_DISCOUNT' AND p.reward=check_row.percent
              AND a.user_id=check_row.user_id AND a.activated_at<=check_row.paid_at
          )
        ) AS exact
      `, [JSON.stringify(evidence)]);
      if (!check[0].exact) return blocked('target-historical-promocode-evidence-mismatch');
    }
    const asJson = JSON.stringify(planned.rows);
    const parity = async () => (await client.query(`
      WITH expected AS MATERIALIZED (${shape}), actual AS MATERIALIZED (
        SELECT ${columns} FROM public.transactions LIMIT $2
      )
      SELECT (SELECT count(*)::int FROM actual) AS present,
        NOT EXISTS (TABLE expected EXCEPT ALL TABLE actual)
        AND NOT EXISTS (TABLE actual EXCEPT ALL TABLE expected) AS exact
    `, [asJson, CAP + 1])).rows[0];
    const before = await parity();
    if (before.present && !before.exact) return blocked('target-payment-history-not-empty-or-identical');
    if (!before.present && planned.rows.length) {
      await client.query(`INSERT INTO public.transactions(${columns}) ${shape}`, [asJson]);
    }
    const after = await parity();
    if (!after.exact) return blocked('payment-insert-roundtrip-mismatch');
    return { result: before.present ? 'historical-payment-rows-already-match-only' : 'historical-payment-insert-rehearsed-and-rolled-back',
      count: planned.rows.length, blockers: {} };
  } finally {
    await client.query('ROLLBACK');
  }
}
