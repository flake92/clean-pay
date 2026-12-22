-- Synthetic local claim entry point. Grant only to cleanpay_gift_fixture_claim.
BEGIN;
CREATE FUNCTION cleanpay_gift_claim_staging.redeem_fixture_gift(
 p_origin text,p_digest text,p_recipient integer,p_operation uuid,p_nonce uuid
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE g cleanpay_gift_claim_staging.grants%ROWTYPE;
DECLARE c cleanpay_gift_claim_staging.claims%ROWTYPE;
DECLARE p cleanpay_gift_claim_staging.fixture_panel_state%ROWTYPE;
DECLARE q text;
DECLARE verdict record;
BEGIN
 IF p_recipient IS NULL OR p_recipient<=0 OR p_operation IS NULL OR p_nonce IS NULL OR
    coalesce(p_digest,'') !~ '^[a-f0-9]{64}$' THEN RETURN 'NOT_AVAILABLE'; END IF;
 SELECT j.* INTO g FROM cleanpay_gift_claim_staging.grants j
 WHERE (j.native_origin,j.code_hmac)=(p_origin,p_digest) FOR UPDATE;
 IF NOT FOUND THEN RETURN 'NOT_AVAILABLE'; END IF;
 SELECT j.* INTO c FROM cleanpay_gift_claim_staging.claims j
 WHERE (j.native_origin,j.grant_id)=(p_origin,g.grant_id) FOR UPDATE;
 IF FOUND THEN
  IF (c.recipient_id,c.operation_id) IS DISTINCT FROM (p_recipient,p_operation)
   THEN RETURN 'NOT_AVAILABLE'; END IF;
  IF c.state='FULFILLED' THEN RETURN 'RECORDED'; END IF;
  RETURN 'HELD';
 END IF;
 SELECT j.* INTO p FROM cleanpay_gift_claim_staging.fixture_panel_state j
 WHERE (j.native_origin,j.recipient_id)=(p_origin,p_recipient) FOR UPDATE;
 IF NOT FOUND OR p.expires_at<=clock_timestamp() THEN RETURN 'NOT_AVAILABLE'; END IF;
 q=encode(sha256(convert_to(jsonb_build_array('fixture-gift-atomic-v1',p_origin,g.grant_id,
  p_recipient,p_operation,p.panel_id,p.revision,30)::text,'UTF8')),'hex');
 SELECT * INTO verdict FROM cleanpay_gift_claim_staging.claim(p_origin,p_digest,p_recipient,
   p_operation,p_nonce,p.panel_id,p.revision,q);
 IF verdict.decision IS DISTINCT FROM 'DISPATCH_ONCE' OR verdict.grant_ref IS DISTINCT FROM g.grant_id THEN
  RETURN 'NOT_AVAILABLE';
 END IF;
 IF cleanpay_gift_claim_staging.apply_fixture_claim(p_origin,g.grant_id,p_recipient,p_operation,p_nonce,
   p.panel_id,p.revision,q) IS DISTINCT FROM 'APPLIED' THEN
  RAISE EXCEPTION 'fixture-only atomic redemption rejected';
 END IF;
 RETURN 'RECORDED';
END
$fn$;
REVOKE EXECUTE ON FUNCTION cleanpay_gift_claim_staging.redeem_fixture_gift(text,text,integer,uuid,uuid) FROM PUBLIC;
COMMIT;
