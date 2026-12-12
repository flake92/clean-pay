-- Fork 0064 payment inventory only. Run as the stopped copy's SELECT role.
-- No zero result is permission to switch or retry; verify writer drain,
-- provider settlement and coverage with independent evidence.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path=pg_catalog;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='15s';
SET LOCAL row_security=off;
DO $$
BEGIN
 IF to_regnamespace('legacy') IS NOT NULL OR (
    SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname IN ('alembic_version','transactions','payment_operations','payment_webhook_events')
    AND c.relkind='r' AND c.relpersistence='p' AND NOT c.relhassubclass
 ) <> 4 THEN RAISE EXCEPTION 'expected ordinary source relations in public'; END IF;
 IF (SELECT array_agg(v.version_num::text) FROM (SELECT version_num FROM public.alembic_version LIMIT 2) v)
 IS DISTINCT FROM ARRAY['0064']::text[] THEN RAISE EXCEPTION 'expected fork revision 0064'; END IF;
END $$;
WITH
tx AS MATERIALIZED (
 SELECT id,user_id,status,cancellation_reason,fulfillment_status,fulfillment_completed_at
 FROM public.transactions LIMIT 100001
),
op AS MATERIALIZED (
 SELECT status,transaction_id,user_id,reconcile_lease_expires_at
 FROM public.payment_operations LIMIT 100001
),
wh AS MATERIALIZED (
 SELECT status,processing_lease_expires_at,manual_required_at
 FROM public.payment_webhook_events LIMIT 100001
),
measure AS (
 SELECT (SELECT count(*) FROM tx) AS tx_total,(SELECT count(*) FROM op) AS op_total,(SELECT count(*) FROM wh) AS wh_total,
 (SELECT count(*) FROM tx WHERE status::text='PENDING') AS pending,
 (SELECT count(*) FROM tx WHERE status::text='CANCELED' AND cancellation_reason IS DISTINCT FROM 'PROVIDER') AS late_payment_risk,
 (SELECT count(*) FROM tx WHERE status::text='COMPLETED' AND (fulfillment_status::text IS DISTINCT FROM 'SUCCEEDED' OR fulfillment_completed_at IS NULL)) AS fulfilled_not_proven,
 (SELECT count(*) FROM tx WHERE status::text='REFUNDED' AND fulfillment_status::text IS DISTINCT FROM 'NOT_STARTED') AS refund_with_entitlement_risk,
 (SELECT count(*) FROM op WHERE status IS DISTINCT FROM 'SUCCEEDED' OR transaction_id IS NULL OR reconcile_lease_expires_at IS NOT NULL) AS operations_to_reconcile,
 (SELECT count(*) FROM op a LEFT JOIN tx b ON b.id=a.transaction_id
  WHERE a.status='SUCCEEDED' AND (b.id IS NULL OR b.user_id IS DISTINCT FROM a.user_id
  OR b.status::text IS DISTINCT FROM 'COMPLETED' OR b.fulfillment_status::text IS DISTINCT FROM 'SUCCEEDED'
  OR b.fulfillment_completed_at IS NULL)) AS succeeded_operation_without_settled_fulfillment,
 (SELECT count(*) FROM wh) AS webhook_queue_rows,
 (SELECT count(*) FROM wh WHERE processing_lease_expires_at IS NOT NULL OR manual_required_at IS NOT NULL) AS webhook_processing_or_manual
)
SELECT CASE WHEN GREATEST(tx_total,op_total,wh_total) > 100000 THEN
 jsonb_build_object('result','blocked','reason','row-cap-exceeded')
 ELSE jsonb_build_object(
 'result',CASE WHEN pending+late_payment_risk+fulfilled_not_proven+refund_with_entitlement_risk+
 operations_to_reconcile+succeeded_operation_without_settled_fulfillment+webhook_queue_rows=0
 THEN 'no-blockers-in-payment-snapshot-only' ELSE 'blocked' END,
 'counts',jsonb_build_object('pending',pending,'latePaymentRisk',late_payment_risk,
 'fulfillmentNotProven',fulfilled_not_proven,'refundWithEntitlementRisk',refund_with_entitlement_risk,
 'operationsToReconcile',operations_to_reconcile,'succeededOperationWithoutSettledFulfillment',succeeded_operation_without_settled_fulfillment,
 'webhookQueueRows',webhook_queue_rows,'webhookProcessingOrManual',webhook_processing_or_manual))
 END AS payment_cutover_audit FROM measure;
ROLLBACK;
