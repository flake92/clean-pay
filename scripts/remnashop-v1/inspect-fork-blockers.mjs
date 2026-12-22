import pg from 'pg';
import { pathToFileURL } from 'node:url';

const MAX_ROWS = 100_000;
// Fixed identifiers and predicates only. No raw rows, keys or provider payloads are returned.
const checks = {
  users: {
    columns: { merged_into_user_id: 'integer', password_reset_expires_at: 'timestamp with time zone',
      subscription_expiration_email_enabled: 'boolean', email_service_notifications_enabled: 'boolean',
      email_news_enabled: 'boolean' },
    counts: {
      mergedAccounts: 'merged_into_user_id IS NOT NULL',
      passwordResetMarkers: 'password_reset_expires_at IS NOT NULL',
      reminderEnabled: 'subscription_expiration_email_enabled IS TRUE',
      serviceEmailDisabled: 'email_service_notifications_enabled IS FALSE',
      newsEmailEnabled: 'email_news_enabled IS TRUE',
    },
  },
  transactions: {
    columns: { status: 'transaction_status', fulfillment_status: 'transaction_fulfillment_status',
      fulfillment_completed_at: 'timestamp with time zone', purchase_type: 'purchase_type', gift_anonymous: 'boolean' },
    counts: {
      pendingTransactions: "status::text = 'PENDING'",
      paymentsWithoutFulfillmentProof: "status::text = 'COMPLETED' AND (fulfillment_status::text IS DISTINCT FROM 'SUCCEEDED' OR fulfillment_completed_at IS NULL)",
      giftTransactions: "purchase_type::text = 'GIFT'",
      anonymousGiftTransactions: "purchase_type::text = 'GIFT' AND gift_anonymous IS TRUE",
    },
  },
  payment_operations: {
    columns: { status: 'character varying', transaction_id: 'integer' },
    counts: {
      paymentOperations: 'TRUE',
      unresolvedPaymentOperations: "status IS DISTINCT FROM 'SUCCEEDED' OR transaction_id IS NULL",
    },
  },
  user_merge_audit: { columns: {}, counts: { mergeAuditEntries: 'TRUE' } },
  payment_webhook_events: { columns: {}, counts: { webhookRowsRequiringReview: 'TRUE' } },
  payment_runtime_control: { columns: {}, counts: { runtimeControlRows: 'TRUE' } },
  referral_rewards: {
    columns: { state: 'referral_reward_state', is_issued: 'boolean' },
    counts: {
      unissuedReferralRewards: 'is_issued IS DISTINCT FROM TRUE',
      unresolvedReferralRewards: "state IS NULL OR state::text NOT IN ('ISSUED', 'SUPERSEDED') OR (state::text = 'ISSUED') IS DISTINCT FROM is_issued",
    },
  },
  referral_reward_resolutions: { columns: {}, counts: { referralResolutionRows: 'TRUE' } },
  referral_reward_backfill_audits: { columns: {}, counts: { referralBackfillRows: 'TRUE' } },
  subscription_email_reminders: {
    columns: { state: 'character varying' },
    counts: { reminderRows: 'TRUE', pendingReminderRows: "state IS NULL OR state NOT IN ('SENT', 'CANCELED', 'FAILED')" },
  },
  web_push_subscriptions: { columns: {}, counts: { pushSubscriptionRows: 'TRUE' } },
  notification_deliveries: {
    columns: { state: 'character varying' },
    counts: { deliveryRows: 'TRUE', pendingDeliveryRows: "state IS NULL OR state NOT IN ('SENT', 'CANCELED', 'FAILED')" },
  },
  notification_feed_items: { columns: {}, counts: { feedRows: 'TRUE' } },
  promocodes: {
    columns: { gift_payment_id: 'uuid', gift_buyer_id: 'integer', gift_anonymous: 'boolean' },
    counts: {
      giftCodeRows: 'gift_payment_id IS NOT NULL OR gift_buyer_id IS NOT NULL OR gift_anonymous IS TRUE',
      incompleteGiftCodeLinks: '(gift_payment_id IS NULL) <> (gift_buyer_id IS NULL)',
    },
  },
  payment_gateways: { columns: { web_only: 'boolean' }, counts: { webOnlyGateways: 'web_only IS TRUE' } },
};

const reviewGroups = {
  'merge-mapping-required': ['mergedAccounts', 'mergeAuditEntries'],
  'credential-policy-required': ['passwordResetMarkers'],
  'payment-state-reconciliation-required': ['pendingTransactions', 'paymentsWithoutFulfillmentProof', 'unresolvedPaymentOperations', 'webhookRowsRequiringReview'],
  'referral-reconciliation-required': ['unissuedReferralRewards', 'unresolvedReferralRewards', 'referralResolutionRows', 'referralBackfillRows'],
  'notification-policy-required': ['reminderEnabled', 'serviceEmailDisabled', 'newsEmailEnabled', 'reminderRows', 'pushSubscriptionRows', 'deliveryRows', 'feedRows'],
  'gift-policy-required': ['giftTransactions', 'giftCodeRows', 'incompleteGiftCodeLinks'],
  'web-only-gateway-policy-required': ['webOnlyGateways'],
};
const blocked = reason => ({ result: 'blocked', blockers: [reason] });
const ident = s => '"' + s + '"';

export async function inspectForkBlockers(client, { maxRows = MAX_ROWS } = {}) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS) throw new RangeError('Invalid row cap');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query('SET LOCAL search_path = pg_catalog');
    // Reject an account that would silently see only an RLS-filtered subset.
    await client.query('SET LOCAL row_security = off');
    const { rows } = await client.query(`
      SELECT c.relname AS relation, c.relkind, c.relpersistence, a.attname AS column,
             CASE WHEN t.typtype = 'e' THEN t.typname ELSE format_type(a.atttypid, NULL) END AS kind,
             tn.nspname AS type_schema
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      LEFT JOIN pg_type t ON t.oid=a.atttypid
      LEFT JOIN pg_namespace tn ON tn.oid=t.typnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1::text[])
    `, [['alembic_version', ...Object.keys(checks)]]);
    function ordinary(table) {
      return rows.some(r => r.relation === table && r.relkind === 'r' && r.relpersistence === 'p');
    }
    function typed(table, column, kind) {
      return rows.some(r => r.relation === table && r.column === column && r.kind === kind
        && ['pg_catalog', 'public'].includes(r.type_schema));
    }
    if (!ordinary('alembic_version') || !(typed('alembic_version', 'version_num', 'character varying')
      || typed('alembic_version', 'version_num', 'text'))) return blocked('expected-fork-revision-0064');
    const { rows: versions } = await client.query('SELECT version_num FROM public.alembic_version LIMIT 2');
    if (versions.length !== 1 || versions[0].version_num !== '0064') return blocked('expected-fork-revision-0064');
    if ((await client.query("SELECT to_regnamespace('legacy') IS NOT NULL AS present")).rows[0].present) {
      return blocked('legacy-schema-already-present');
    }

    const missing = [];
    for (const [table, { columns }] of Object.entries(checks)) {
      if (!ordinary(table)) { missing.push('expected-table:' + table); continue; }
      for (const [column, kind] of Object.entries(columns)) {
        if (!typed(table, column, kind)) missing.push('expected-column:' + table + '.' + column);
      }
    }
    if (missing.length) return { result: 'blocked', blockers: missing };

    const counts = {};
    for (const [table, { columns, counts: predicates }] of Object.entries(checks)) {
      const projection = Object.keys(columns).map(ident).join(', ') || '1 AS present';
      const aggregates = Object.entries(predicates).map(([k, p]) => `count(*) FILTER (WHERE ${p})::text AS ${ident(k)}`);
      const result = await client.query(`
        SELECT count(*)::text AS limit_check, ${aggregates.join(', ')}
        FROM (SELECT ${projection} FROM public.${ident(table)} LIMIT $1) AS bounded_rows
      `, [maxRows + 1]);
      const { limit_check, ...values } = result.rows[0];
      if (Number(limit_check) > maxRows) return blocked('row-cap-exceeded:' + table);
      Object.assign(counts, values);
    }
    const blockers = Object.entries(reviewGroups).filter(([, keys]) => keys.some(key => counts[key] !== '0')).map(([name]) => name);
    return { result: blockers.length ? 'blocked' : 'no-blockers-in-this-check-only', revision: '0064', counts, blockers };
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
  const maxRows = process.env.CLEANPAY_AUDIT_MAX_ROWS === undefined ? MAX_ROWS : Number(process.env.CLEANPAY_AUDIT_MAX_ROWS);
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS) {
    console.error('CLEANPAY_AUDIT_MAX_ROWS must be an integer from 1 to 100000.');
    return 1;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const report = await inspectForkBlockers(client, { maxRows });
    console.log(JSON.stringify(report, null, 2));
    return report.result === 'blocked' ? 2 : 0;
  } catch {
    console.error('Audit failed; no eligibility conclusion. Check staging connectivity, copied schema, read permissions and query limits.');
    return 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
