-- Dedicated CleanPay staging template, not a production or automatic migration.
BEGIN;
CREATE SCHEMA cleanpay_gift_claim_staging;
REVOKE ALL ON SCHEMA cleanpay_gift_claim_staging FROM PUBLIC;

CREATE TABLE cleanpay_gift_claim_staging.grants (
  native_origin text NOT NULL CHECK (native_origin ~ '^https://[a-z0-9.-]{1,253}(:[0-9]{1,5})?$'),
  grant_id uuid NOT NULL,
  payment_proof uuid NOT NULL,
  code_hmac text NOT NULL CHECK (code_hmac ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  funding text NOT NULL CHECK (funding IN ('SETTLED_VERIFIED','HELD')),
  duration_days integer NOT NULL CHECK (duration_days >= 0),
  PRIMARY KEY (native_origin,grant_id),
  UNIQUE (native_origin,payment_proof),
  UNIQUE (native_origin,code_hmac)
);

CREATE TABLE cleanpay_gift_claim_staging.claims (
  native_origin text NOT NULL,
  grant_id uuid NOT NULL,
  recipient_id integer NOT NULL CHECK (recipient_id > 0),
  operation_id uuid NOT NULL,
  dispatch_nonce uuid NOT NULL,
  panel_id uuid NOT NULL,
  before_revision text NOT NULL CHECK (before_revision ~ '^[a-f0-9]{64}$'),
  quote_hash text NOT NULL CHECK (quote_hash ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'DISPATCHING' CHECK (state IN ('DISPATCHING','OUTCOME_UNKNOWN','FULFILLED')),
  panel_receipt text CHECK (panel_receipt ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (native_origin,grant_id),
  UNIQUE (native_origin,recipient_id,operation_id),
  UNIQUE (native_origin,dispatch_nonce),
  UNIQUE (native_origin,panel_receipt),
  FOREIGN KEY (native_origin,grant_id) REFERENCES cleanpay_gift_claim_staging.grants(native_origin,grant_id),
  CHECK ((state = 'FULFILLED') = (panel_receipt IS NOT NULL))
);
REVOKE ALL ON ALL TABLES IN SCHEMA cleanpay_gift_claim_staging FROM PUBLIC;

CREATE FUNCTION cleanpay_gift_claim_staging.claim(
  p_origin text,p_digest text,p_recipient integer,p_operation uuid,p_nonce uuid,
  p_panel uuid,p_revision text,p_quote text
) RETURNS TABLE(decision text,grant_ref uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE g cleanpay_gift_claim_staging.grants%ROWTYPE;
DECLARE c cleanpay_gift_claim_staging.claims%ROWTYPE;
BEGIN
  IF p_recipient IS NULL OR p_recipient<=0 OR p_operation IS NULL OR p_nonce IS NULL OR p_panel IS NULL OR
    coalesce(p_revision,'') !~ '^[a-f0-9]{64}$' OR coalesce(p_quote,'') !~ '^[a-f0-9]{64}$'
    THEN RETURN QUERY SELECT 'NOT_AVAILABLE'::text,NULL::uuid; RETURN;
  END IF;
  SELECT d.* INTO g FROM cleanpay_gift_claim_staging.grants d
    WHERE d.native_origin=p_origin AND d.code_hmac=p_digest FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'NOT_AVAILABLE'::text,NULL::uuid; RETURN; END IF;
  SELECT d.* INTO c FROM cleanpay_gift_claim_staging.claims d
    WHERE (d.native_origin,d.grant_id)=(g.native_origin,g.grant_id);
  IF FOUND THEN
    IF (c.recipient_id,c.operation_id,c.panel_id,c.before_revision,c.quote_hash) IS DISTINCT FROM
      (p_recipient,p_operation,p_panel,p_revision,p_quote)
      THEN RETURN QUERY SELECT 'NOT_AVAILABLE'::text,NULL::uuid;
    ELSIF c.state='FULFILLED' THEN RETURN QUERY SELECT 'RECORDED'::text,NULL::uuid;
    ELSE RETURN QUERY SELECT 'DO_NOT_RESEND'::text,NULL::uuid;
    END IF;
    RETURN;
  END IF;
  IF g.funding <> 'SETTLED_VERIFIED' OR g.expires_at <= clock_timestamp()
    THEN RETURN QUERY SELECT 'NOT_AVAILABLE'::text,NULL::uuid; RETURN;
  END IF;
  INSERT INTO cleanpay_gift_claim_staging.claims
    (native_origin,grant_id,recipient_id,operation_id,dispatch_nonce,panel_id,before_revision,quote_hash)
    VALUES(g.native_origin,g.grant_id,p_recipient,p_operation,p_nonce,p_panel,p_revision,p_quote)
    ON CONFLICT DO NOTHING;
  IF FOUND THEN RETURN QUERY SELECT 'DISPATCH_ONCE'::text,g.grant_id;
  ELSE RETURN QUERY SELECT 'NOT_AVAILABLE'::text,NULL::uuid; END IF;
END
$fn$;

CREATE FUNCTION cleanpay_gift_claim_staging.hold(
  p_origin text,p_grant uuid,p_recipient integer,p_operation uuid,p_nonce uuid,p_panel uuid,p_revision text,p_quote text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  UPDATE cleanpay_gift_claim_staging.claims c SET state='OUTCOME_UNKNOWN'
  WHERE (c.native_origin,c.grant_id,c.recipient_id,c.operation_id,c.dispatch_nonce,c.panel_id,c.before_revision,c.quote_hash)
  =(p_origin,p_grant,p_recipient,p_operation,p_nonce,p_panel,p_revision,p_quote) AND c.state='DISPATCHING';
  RETURN FOUND;
END
$fn$;

-- Grant only to a reconciler after independent panel readback, not general Web code.
CREATE FUNCTION cleanpay_gift_claim_staging.confirm(
  p_origin text,p_grant uuid,p_recipient integer,p_operation uuid,p_nonce uuid,p_panel uuid,p_revision text,p_quote text,p_receipt text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  IF coalesce(p_receipt,'') !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
  UPDATE cleanpay_gift_claim_staging.claims c SET state='FULFILLED',panel_receipt=p_receipt
  WHERE (c.native_origin,c.grant_id,c.recipient_id,c.operation_id,c.dispatch_nonce,c.panel_id,c.before_revision,c.quote_hash)
  =(p_origin,p_grant,p_recipient,p_operation,p_nonce,p_panel,p_revision,p_quote)
    AND c.state IN ('DISPATCHING','OUTCOME_UNKNOWN');
  RETURN FOUND;
EXCEPTION WHEN unique_violation THEN RETURN false;
END
$fn$;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA cleanpay_gift_claim_staging FROM PUBLIC;
COMMIT;
