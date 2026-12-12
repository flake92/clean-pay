-- Dedicated CleanPay staging simulator only, not a production migration.
BEGIN;
CREATE TABLE cleanpay_gift_checkout_staging.fixture_issuance (
  native_origin text NOT NULL,
  owner_id integer NOT NULL,
  operation_id uuid NOT NULL,
  external_id text NOT NULL,
  event_id uuid NOT NULL,
  receipt_hash text NOT NULL CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
  paid_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  sealed_code jsonb NOT NULL,
  PRIMARY KEY (native_origin,owner_id,operation_id),
  UNIQUE (native_origin,event_id),
  UNIQUE (native_origin,external_id),
  FOREIGN KEY (native_origin,owner_id,operation_id)
    REFERENCES cleanpay_gift_checkout_staging.invoice_intents(native_origin,owner_id,operation_id)
);
REVOKE ALL ON cleanpay_gift_checkout_staging.fixture_issuance FROM PUBLIC;

-- Caller must independently verify a simulated settlement event.
CREATE FUNCTION cleanpay_gift_checkout_staging.install_fixture_settlement(
  p_origin text,p_owner integer,p_operation uuid,p_quote text,p_minor bigint,p_currency text,
  p_external text,p_event uuid,p_receipt text,p_paid_at timestamptz,p_sealed jsonb
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE inv cleanpay_gift_checkout_staging.invoice_intents%ROWTYPE;
DECLARE gift cleanpay_gift_checkout_staging.fixture_issuance%ROWTYPE;
BEGIN
  SELECT j.* INTO inv FROM cleanpay_gift_checkout_staging.invoice_intents j
    WHERE (j.native_origin,j.owner_id,j.operation_id)=(p_origin,p_owner,p_operation) FOR UPDATE;
  IF NOT FOUND OR inv.state<>'PENDING' OR inv.provider_account<>'fixture-only-provider' OR
    (inv.external_id,inv.quote_hash,inv.price_minor,inv.currency) IS DISTINCT FROM
    (p_external,p_quote,p_minor,p_currency) OR p_event IS NULL OR
    coalesce(p_receipt,'') !~ '^[a-f0-9]{64}$' OR p_paid_at IS NULL OR
    NOT isfinite(p_paid_at) OR p_paid_at < inv.created_at OR p_paid_at > clock_timestamp()
  THEN RETURN 'HELD'; END IF;
  SELECT d.* INTO gift FROM cleanpay_gift_checkout_staging.fixture_issuance d
    WHERE (d.native_origin,d.owner_id,d.operation_id)=(p_origin,p_owner,p_operation);
  IF FOUND THEN
    IF (gift.external_id,gift.event_id,gift.receipt_hash,gift.paid_at) IS DISTINCT FROM
      (p_external,p_event,p_receipt,p_paid_at) THEN RETURN 'HELD'; END IF;
    RETURN 'ALREADY_ISSUED';
  END IF;
  IF jsonb_typeof(p_sealed) IS DISTINCT FROM 'object' THEN RETURN 'HELD'; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_sealed))<>5 OR
    coalesce(p_sealed->>'version','') !~ '^[A-Za-z0-9._:-]{1,128}$' OR
    coalesce(p_sealed->>'handle','') !~ '^[a-f0-9]{64}$' OR
    coalesce(p_sealed->>'nonce','') !~ '^[A-Za-z0-9_-]{16}$' OR
    coalesce(p_sealed->>'tag','') !~ '^[A-Za-z0-9_-]{22}$' OR
    coalesce(p_sealed->>'sealed','') !~ '^[A-Za-z0-9_-]{2,171}$'
  THEN RETURN 'HELD'; END IF;
  INSERT INTO cleanpay_gift_checkout_staging.fixture_issuance
    (native_origin,owner_id,operation_id,external_id,event_id,receipt_hash,paid_at,expires_at,sealed_code)
    VALUES(p_origin,p_owner,p_operation,p_external,p_event,p_receipt,p_paid_at,p_paid_at+interval '365 days',p_sealed);
  RETURN 'ISSUED';
EXCEPTION WHEN unique_violation THEN RETURN 'HELD';
END
$fn$;
REVOKE EXECUTE ON FUNCTION cleanpay_gift_checkout_staging.install_fixture_settlement(text,integer,uuid,text,bigint,text,text,uuid,text,timestamptz,jsonb) FROM PUBLIC;
COMMIT;
