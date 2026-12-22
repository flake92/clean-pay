\set ON_ERROR_STOP on
SET TIME ZONE 'UTC';
DO $$
BEGIN
 IF (SELECT count(*) FROM transactions WHERE is_test) <> 3 OR (SELECT count(*) FROM subscriptions) <> 1 THEN
   RAISE EXCEPTION 'fixture cardinality changed';
 END IF;
 IF NOT EXISTS (
   SELECT 1 FROM transactions t JOIN subscriptions s ON s.id=t.fulfilled_subscription_id AND s.user_id=t.user_id
   JOIN users u ON u.id=s.user_id WHERE t.idempotency_key='00000000-0000-4000-8000-000000000101'
   AND t.status='PAID' AND t.currency='RUB' AND t.final_price=125 AND t.is_test AND t.paid_at IS NOT NULL
   AND s.remnawave_user_id=777001 AND u.name='fixture-upgrade-owner'
 ) THEN RAISE EXCEPTION 'paid ownership or subscription link changed'; END IF;
 IF NOT EXISTS (
   SELECT 1 FROM transactions t JOIN subscriptions s ON s.id=t.target_subscription_id AND s.user_id=t.user_id
   WHERE t.idempotency_key='00000000-0000-4000-8000-000000000102'
   AND t.status='PENDING' AND t.fulfilled_subscription_id IS NULL AND t.external_payment_id IS NULL
 ) THEN RAISE EXCEPTION 'pending own renewal changed'; END IF;
 IF NOT EXISTS (
   SELECT 1 FROM transactions t JOIN users u ON u.id=t.user_id
   WHERE t.idempotency_key='00000000-0000-4000-8000-000000000103' AND t.status='PENDING'
   AND t.fulfilled_subscription_id IS NULL AND t.target_subscription_id IS NULL AND u.name='fixture-upgrade-peer'
 ) THEN RAISE EXCEPTION 'peer isolation changed'; END IF;
END $$;
SELECT jsonb_build_array(
  (SELECT jsonb_agg(jsonb_build_array(id,name) ORDER BY id) FROM users WHERE name LIKE 'fixture-upgrade-%'),
  (SELECT jsonb_agg(jsonb_build_array(id,user_id,remnawave_user_id,status,expire_at,plan_snapshot) ORDER BY id) FROM subscriptions),
  (SELECT jsonb_agg(jsonb_build_array(id,user_id,plan_id,idempotency_key,status,currency,final_price,purchase_type,
    target_subscription_id,fulfilled_subscription_id,external_payment_id,paid_at,fulfilled_at,is_test) ORDER BY id) FROM transactions WHERE is_test));
