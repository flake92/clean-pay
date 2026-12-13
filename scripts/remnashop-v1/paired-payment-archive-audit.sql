-- Paired 0064/1058 staging diagnosis only. Not a migration or a cutover gate.
-- Compare its legacy fingerprint with an independently restored sealed 0064.
-- Use a scoped read-only operator role on the disposable paired database.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path=pg_catalog;
SET LOCAL row_security=off;
SET LOCAL statement_timeout='15s';
SET LOCAL lock_timeout='2s';
SET LOCAL TIME ZONE 'UTC';
DO $scope$
BEGIN
 IF (
  SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE c.relkind='r' AND c.relpersistence='p' AND NOT c.relhassubclass AND
    ((n.nspname='legacy' AND c.relname IN ('alembic_version','transactions','payment_operations','payment_webhook_events'))
     OR (n.nspname='public' AND c.relname IN ('alembic_version','transactions')))
 ) <> 6 THEN RAISE EXCEPTION 'expected ordinary paired staging relations'; END IF;
 IF (SELECT array_agg(v.version_num::text) FROM (SELECT version_num FROM legacy.alembic_version LIMIT 2) v)
 IS DISTINCT FROM ARRAY['0064']::text[] OR
 (SELECT array_agg(v.version_num::text) FROM (SELECT version_num FROM public.alembic_version LIMIT 2) v)
 IS DISTINCT FROM ARRAY['1058']::text[]
 THEN RAISE EXCEPTION 'expected exact paired staging revisions 0064 and 1058'; END IF;
END $scope$;
WITH
 l AS MATERIALIZED (
  SELECT t.id,t.user_id,t.payment_id, t.status,t.cancellation_reason,t.fulfillment_status,
    t.fulfillment_completed_at,t.is_test,to_jsonb(t) AS row_digest_input
  FROM legacy.transactions t LIMIT 100001
 ),
 n AS MATERIALIZED (
  SELECT id,user_id,idempotency_key FROM public.transactions LIMIT 100001
 ),
 o AS MATERIALIZED (
  SELECT status,transaction_id,reconcile_lease_expires_at FROM legacy.payment_operations LIMIT 100001
 ),
 w AS MATERIALIZED (
  SELECT processing_lease_expires_at,manual_required_at FROM legacy.payment_webhook_events LIMIT 100001
 ),
 counts AS (
  SELECT (SELECT count(*) FROM l) AS old,(SELECT count(*) FROM n) AS native,
   (SELECT count(*) FROM o) AS operations,(SELECT count(*) FROM w) AS webhooks
 )
SELECT CASE WHEN GREATEST(old,native,operations,webhooks)>100000 THEN
 jsonb_build_object('result','blocked','reason','row-cap-exceeded')
 ELSE jsonb_build_object(
   'result','paired-diagnostic-only',
   'legacy_archive_rows',old,
   'legacy_archive_sha256',(SELECT encode(sha256(convert_to(
      COALESCE(jsonb_agg(row_digest_input ORDER BY id)::text,'[]'),'UTF8')),'hex') FROM l),
   'legacy_distinct_stable_keys',(SELECT count(DISTINCT payment_id) FROM l),
   'legacy_test_rows',(SELECT count(*) FROM l WHERE is_test),
   'native_rows',native,
   'native_distinct_stable_keys',(SELECT count(DISTINCT idempotency_key) FROM n),
   'stable_key_overlap',(SELECT count(*) FROM l WHERE EXISTS(SELECT 1 FROM n WHERE n.idempotency_key=l.payment_id::text)),
   'same_numeric_id_different_key',(SELECT count(*) FROM l JOIN n USING(id) WHERE l.payment_id::text IS DISTINCT FROM n.idempotency_key),
   'cross_owner_numeric_collision',(SELECT count(*) FROM l JOIN n USING(id)
      WHERE l.payment_id::text IS DISTINCT FROM n.idempotency_key AND l.user_id IS DISTINCT FROM n.user_id),
   'pending',(SELECT count(*) FROM l WHERE status::text='PENDING'),
   'late_payment_risk',(SELECT count(*) FROM l WHERE status::text='CANCELED' AND cancellation_reason IS DISTINCT FROM 'PROVIDER'),
   'fulfillment_not_proven',(SELECT count(*) FROM l WHERE status::text='COMPLETED'
      AND (fulfillment_status::text IS DISTINCT FROM 'SUCCEEDED' OR fulfillment_completed_at IS NULL)),
   'refund_entitlement_risk',(SELECT count(*) FROM l WHERE status::text='REFUNDED' AND fulfillment_status::text IS DISTINCT FROM 'NOT_STARTED'),
   'operations_to_reconcile',(SELECT count(*) FROM o WHERE status IS DISTINCT FROM 'SUCCEEDED'
      OR transaction_id IS NULL OR reconcile_lease_expires_at IS NOT NULL),
   'webhook_queue_rows',webhooks,
   'webhooks_with_lease_or_manual_review',(SELECT count(*) FROM w WHERE processing_lease_expires_at IS NOT NULL OR manual_required_at IS NOT NULL)
 ) END AS paired_payment_archive_audit FROM counts;
ROLLBACK;