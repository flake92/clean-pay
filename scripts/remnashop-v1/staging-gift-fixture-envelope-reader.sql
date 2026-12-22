-- Dedicated CleanPay local fixture only. Reader may execute this function; no
-- direct table access and no share of the settlement/checkout capabilities.
BEGIN;
CREATE FUNCTION cleanpay_gift_checkout_staging.read_own_fixture_envelope(
  p_origin text,p_owner integer,p_operation uuid
) RETURNS TABLE(external_id text, sealed_code jsonb, expires_at_ms bigint)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT g.external_id,g.sealed_code,(extract(epoch FROM g.expires_at)*1000)::bigint
    FROM cleanpay_gift_checkout_staging.fixture_issuance g
    JOIN cleanpay_gift_checkout_staging.invoice_intents i
      ON (i.native_origin,i.owner_id,i.operation_id)=(g.native_origin,g.owner_id,g.operation_id)
    WHERE g.native_origin=p_origin AND g.owner_id=p_owner AND g.operation_id=p_operation
      AND g.expires_at>clock_timestamp() AND i.state='PENDING'
      AND i.provider_account='fixture-only-provider' AND i.external_id=g.external_id;
$fn$;
REVOKE EXECUTE ON FUNCTION cleanpay_gift_checkout_staging.read_own_fixture_envelope(text,integer,uuid) FROM PUBLIC;
COMMIT;
