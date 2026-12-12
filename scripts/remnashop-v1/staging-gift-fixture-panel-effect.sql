-- Dedicated CleanPay local test simulator ONLY. No actual panel connection.
BEGIN;
CREATE TABLE cleanpay_gift_claim_staging.fixture_panel_state (
  native_origin text NOT NULL,
  recipient_id integer NOT NULL CHECK (recipient_id>0),
  panel_id uuid NOT NULL,
  revision text NOT NULL CHECK (revision ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  PRIMARY KEY (native_origin,recipient_id),
  UNIQUE (native_origin,panel_id)
);
REVOKE ALL ON cleanpay_gift_claim_staging.fixture_panel_state FROM PUBLIC;

CREATE FUNCTION cleanpay_gift_claim_staging.apply_fixture_claim(
  p_origin text,p_grant uuid,p_recipient integer,p_operation uuid,p_nonce uuid,
  p_panel uuid,p_before text,p_quote text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c cleanpay_gift_claim_staging.claims%ROWTYPE;
DECLARE p cleanpay_gift_claim_staging.fixture_panel_state%ROWTYPE;
DECLARE receipt text;
BEGIN
  SELECT j.* INTO c FROM cleanpay_gift_claim_staging.claims j
    WHERE (j.native_origin,j.grant_id)=(p_origin,p_grant) FOR UPDATE;
  IF NOT FOUND OR
   (c.recipient_id,c.operation_id,c.dispatch_nonce,c.panel_id,c.before_revision,c.quote_hash)
    IS DISTINCT FROM (p_recipient,p_operation,p_nonce,p_panel,p_before,p_quote)
  THEN RETURN 'HELD'; END IF;
  IF c.state='FULFILLED' THEN RETURN 'ALREADY_APPLIED'; END IF;
  IF c.state<>'DISPATCHING' THEN RETURN 'HELD'; END IF;
  IF NOT EXISTS (
   SELECT 1 FROM cleanpay_gift_claim_staging.grants g
    JOIN cleanpay_gift_checkout_staging.fixture_issuance s
    ON (s.native_origin,s.operation_id,s.event_id)=(g.native_origin,g.grant_id,g.payment_proof)
    WHERE g.native_origin=p_origin AND g.grant_id=p_grant AND g.funding='SETTLED_VERIFIED'
      AND g.duration_days=30 AND s.sealed_code->>'handle'=g.code_hmac AND g.expires_at=s.expires_at
  ) THEN RETURN 'HELD'; END IF;
  SELECT j.* INTO p FROM cleanpay_gift_claim_staging.fixture_panel_state j
    WHERE (j.native_origin,j.recipient_id,j.panel_id)=(p_origin,p_recipient,p_panel) FOR UPDATE;
  IF NOT FOUND OR p.revision IS DISTINCT FROM p_before OR p.expires_at<=clock_timestamp()
  THEN RETURN 'HELD'; END IF;
  receipt=encode(sha256(convert_to(jsonb_build_array('fixture-gift-effect-v1',p_origin,p_grant,p_recipient,
    p_operation,p_nonce,p_panel,p_before,p_quote,extract(epoch FROM p.expires_at))::text,'UTF8')),'hex');
  UPDATE cleanpay_gift_claim_staging.fixture_panel_state j
    SET revision=receipt, expires_at=p.expires_at+interval '720 hours'
    WHERE (j.native_origin,j.recipient_id,j.panel_id)=(p_origin,p_recipient,p_panel);
  IF NOT cleanpay_gift_claim_staging.confirm(p_origin,p_grant,p_recipient,p_operation,p_nonce,p_panel,p_before,p_quote,receipt)
  THEN RAISE EXCEPTION 'fixture effect could not bind exact receipt'; END IF;
  RETURN 'APPLIED';
END
$fn$;

REVOKE EXECUTE ON FUNCTION cleanpay_gift_claim_staging.apply_fixture_claim(text,uuid,integer,uuid,uuid,uuid,text,text) FROM PUBLIC;
COMMIT;
