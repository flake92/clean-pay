-- Dedicated CleanPay local fixture bridge; not a production or automatic migration.
-- This fixture has one fixed +30 day entitlement. No caller-supplied duration.
BEGIN;
CREATE FUNCTION cleanpay_gift_claim_staging.link_fixture_issuance(
  p_origin text, p_owner integer, p_operation uuid
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE s cleanpay_gift_checkout_staging.fixture_issuance%ROWTYPE;
DECLARE i cleanpay_gift_checkout_staging.invoice_intents%ROWTYPE;
DECLARE g cleanpay_gift_claim_staging.grants%ROWTYPE;
DECLARE digest text;
BEGIN
  SELECT j.* INTO i FROM cleanpay_gift_checkout_staging.invoice_intents j
    WHERE (j.native_origin,j.owner_id,j.operation_id)=(p_origin,p_owner,p_operation) FOR UPDATE;
  IF NOT FOUND OR i.state<>'PENDING' OR i.provider_account<>'fixture-only-provider' THEN RETURN 'HELD'; END IF;
  SELECT d.* INTO s FROM cleanpay_gift_checkout_staging.fixture_issuance d
    WHERE (d.native_origin,d.owner_id,d.operation_id)=(p_origin,p_owner,p_operation) FOR UPDATE;
  IF NOT FOUND OR s.external_id IS DISTINCT FROM i.external_id OR s.expires_at <= clock_timestamp()
    OR s.sealed_code->>'version' IS DISTINCT FROM 'fixture-checkout-v1'
  THEN RETURN 'HELD'; END IF;
  digest=s.sealed_code->>'handle';
  IF coalesce(digest,'') !~ '^[a-f0-9]{64}$' THEN RETURN 'HELD'; END IF;
  SELECT q.* INTO g FROM cleanpay_gift_claim_staging.grants q
    WHERE (q.native_origin,q.grant_id)=(p_origin,p_operation);
  IF FOUND THEN
    IF (g.payment_proof,g.code_hmac,g.expires_at,g.funding,g.duration_days) IS NOT DISTINCT FROM
      (s.event_id,digest,s.expires_at,'SETTLED_VERIFIED'::text,30)
    THEN RETURN 'ALREADY_LINKED'; END IF;
    RETURN 'HELD';
  END IF;
  INSERT INTO cleanpay_gift_claim_staging.grants
    (native_origin,grant_id,payment_proof,code_hmac,expires_at,funding,duration_days)
    VALUES(p_origin,p_operation,s.event_id,digest,s.expires_at,'SETTLED_VERIFIED',30);
  RETURN 'LINKED';
EXCEPTION WHEN unique_violation THEN RETURN 'HELD';
END
$fn$;
REVOKE EXECUTE ON FUNCTION cleanpay_gift_claim_staging.link_fixture_issuance(text,integer,uuid) FROM PUBLIC;
COMMIT;
