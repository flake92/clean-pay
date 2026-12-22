-- Provision only alongside staging-gift-checkout-journal.sql in the dedicated fixture database.
BEGIN;
CREATE TABLE cleanpay_gift_checkout_staging.fixture_quotes (
  native_origin text NOT NULL CHECK (native_origin ~ '^https://[a-z0-9.-]{1,253}(:[0-9]{1,5})?$'),
  owner_id integer NOT NULL CHECK (owner_id > 0),
  operation_id uuid NOT NULL,
  quote_hash text NOT NULL CHECK (quote_hash ~ '^[a-f0-9]{64}$'),
  price_minor bigint NOT NULL CHECK (price_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_account text NOT NULL DEFAULT 'fixture-only-provider' CHECK (provider_account='fixture-only-provider'),
  valid_until timestamptz NOT NULL,
  PRIMARY KEY (native_origin, owner_id, operation_id)
);
REVOKE ALL ON cleanpay_gift_checkout_staging.fixture_quotes FROM PUBLIC;

CREATE FUNCTION cleanpay_gift_checkout_staging.read_fixture_quote(
  p_origin text,p_owner integer,p_operation uuid,p_quote text
) RETURNS TABLE(price_minor text,currency text,valid_until_ms bigint)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT f.price_minor::text,f.currency,(extract(epoch FROM f.valid_until)*1000)::bigint
    FROM cleanpay_gift_checkout_staging.fixture_quotes f
    WHERE f.native_origin=p_origin AND f.owner_id=p_owner AND f.operation_id=p_operation AND f.quote_hash=p_quote
      AND f.valid_until>clock_timestamp() AND f.provider_account='fixture-only-provider';
$fn$;
REVOKE EXECUTE ON FUNCTION cleanpay_gift_checkout_staging.read_fixture_quote(text,integer,uuid,text) FROM PUBLIC;
COMMIT;
