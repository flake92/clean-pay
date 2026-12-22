-- Dedicated CleanPay staging SQL; never part of a RemnaShop/production migration.
-- Owner must be a separate provisioning role. No runtime table access.
BEGIN;
CREATE SCHEMA cleanpay_gift_checkout_staging;
REVOKE ALL ON SCHEMA cleanpay_gift_checkout_staging FROM PUBLIC;

CREATE TABLE cleanpay_gift_checkout_staging.invoice_intents (
  native_origin text NOT NULL CHECK (native_origin ~ '^https://[a-z0-9.-]{1,253}(:[0-9]{1,5})?$'),
  owner_id integer NOT NULL CHECK (owner_id > 0),
  operation_id uuid NOT NULL,
  quote_hash text NOT NULL CHECK (quote_hash ~ '^[a-f0-9]{64}$'),
  price_minor bigint NOT NULL CHECK (price_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_account text NOT NULL CHECK (provider_account ~ '^[A-Za-z0-9._:-]{1,80}$'),
  state text NOT NULL DEFAULT 'DISPATCHING' CHECK (state IN ('DISPATCHING', 'PENDING', 'UNKNOWN')),
  external_id text CHECK (external_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (native_origin, owner_id, operation_id),
  UNIQUE (native_origin, provider_account, external_id),
  CHECK ((state = 'PENDING') = (external_id IS NOT NULL))
);
REVOKE ALL ON cleanpay_gift_checkout_staging.invoice_intents FROM PUBLIC;

CREATE FUNCTION cleanpay_gift_checkout_staging.reserve_invoice(
  p_origin text, p_owner integer, p_operation uuid, p_quote text, p_minor bigint,
  p_currency text, p_provider text
) RETURNS TABLE(decision text, external text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE saved cleanpay_gift_checkout_staging.invoice_intents%ROWTYPE;
BEGIN
  INSERT INTO cleanpay_gift_checkout_staging.invoice_intents
    (native_origin,owner_id,operation_id,quote_hash,price_minor,currency,provider_account)
    VALUES(p_origin,p_owner,p_operation,p_quote,p_minor,p_currency,p_provider)
    ON CONFLICT DO NOTHING;
  IF FOUND THEN RETURN QUERY SELECT 'SEND_ONCE'::text, NULL::text; RETURN; END IF;
  SELECT j.* INTO saved FROM cleanpay_gift_checkout_staging.invoice_intents j
    WHERE j.native_origin=p_origin AND j.owner_id=p_owner AND j.operation_id=p_operation;
  IF NOT FOUND OR
    (saved.quote_hash,saved.price_minor,saved.currency,saved.provider_account)
      IS DISTINCT FROM (p_quote,p_minor,p_currency,p_provider)
  THEN RETURN QUERY SELECT 'CONFLICT'::text, NULL::text; RETURN; END IF;
  IF saved.state='PENDING' THEN RETURN QUERY SELECT 'REPLAY'::text, saved.external_id;
  ELSE RETURN QUERY SELECT 'DO_NOT_RESEND'::text, NULL::text; END IF;
END
$fn$;

CREATE FUNCTION cleanpay_gift_checkout_staging.bind_invoice(
  p_origin text, p_owner integer, p_operation uuid, p_provider text, p_external text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF p_external IS NULL OR p_external !~ '^[A-Za-z0-9._:-]{1,128}$' THEN RETURN false; END IF;
  UPDATE cleanpay_gift_checkout_staging.invoice_intents j SET state='PENDING',external_id=p_external
    WHERE j.native_origin=p_origin AND j.owner_id=p_owner AND j.operation_id=p_operation
      AND j.provider_account=p_provider AND j.state='DISPATCHING';
  RETURN FOUND;
EXCEPTION WHEN unique_violation THEN RETURN false;
END
$fn$;

CREATE FUNCTION cleanpay_gift_checkout_staging.hold_invoice(
  p_origin text, p_owner integer, p_operation uuid, p_provider text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  UPDATE cleanpay_gift_checkout_staging.invoice_intents j SET state='UNKNOWN'
    WHERE j.native_origin=p_origin AND j.owner_id=p_owner AND j.operation_id=p_operation
      AND j.provider_account=p_provider AND j.state='DISPATCHING';
  RETURN FOUND;
END
$fn$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA cleanpay_gift_checkout_staging FROM PUBLIC;
COMMIT;
