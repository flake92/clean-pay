-- Experimental database rehearsal. Not a Prisma migration and not a checkout route.
CREATE SCHEMA cleanpay_native_order_rehearsal;
REVOKE ALL ON SCHEMA cleanpay_native_order_rehearsal FROM PUBLIC;

CREATE TABLE cleanpay_native_order_rehearsal.dispatch (
  connector text NOT NULL CHECK (connector ~ '^[a-z][a-z0-9-]{0,62}$'),
  account_id integer NOT NULL CHECK (account_id > 0),
  operation_id uuid NOT NULL,
  claim_id uuid NOT NULL UNIQUE,
  plan_id integer NOT NULL CHECK (plan_id > 0),
  duration_days integer NOT NULL CHECK (duration_days >= 0),
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
  currency text NOT NULL CHECK (currency IN ('RUB', 'USD', 'XTR')),
  state text NOT NULL DEFAULT 'DISPATCHING' CHECK (state IN ('DISPATCHING', 'OUTCOME_UNKNOWN', 'ORDER_CONFIRMED')),
  order_id bigint CHECK (order_id BETWEEN 1 AND 9007199254740991),
  CONSTRAINT unique_provider_order UNIQUE (connector, order_id),
  CHECK ((state = 'ORDER_CONFIRMED') = (order_id IS NOT NULL)),
  PRIMARY KEY (connector, account_id, operation_id)
);

-- A new operation UUID is not proof that the previous attempt had no effect.
-- Do not include amount or currency: a price change does not resolve an order.
-- This schema models NEW orders only; do not share the index with renewals.
CREATE UNIQUE INDEX one_unresolved_new_order_per_selection
ON cleanpay_native_order_rehearsal.dispatch
  (connector, account_id, plan_id, duration_days)
WHERE state IN ('DISPATCHING', 'OUTCOME_UNKNOWN');

-- A durable insert is required before the one permitted dispatch attempt.
-- An existing row never releases another dispatch claim, even after a timeout.
CREATE FUNCTION cleanpay_native_order_rehearsal.claim(
  p_connector text, p_account integer, p_operation uuid, p_claim uuid,
  p_plan integer, p_days integer, p_minor bigint, p_currency text
) RETURNS TABLE(decision text, confirmed_order_id bigint)
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE existing cleanpay_native_order_rehearsal.dispatch%ROWTYPE;
BEGIN
  INSERT INTO cleanpay_native_order_rehearsal.dispatch
    (connector, account_id, operation_id, claim_id, plan_id, duration_days, amount_minor, currency)
  VALUES (p_connector, p_account, p_operation, p_claim, p_plan, p_days, p_minor, p_currency)
  ON CONFLICT DO NOTHING;
  IF FOUND THEN RETURN QUERY SELECT 'DISPATCH_ONCE'::text, NULL::bigint; RETURN; END IF;
  SELECT d.* INTO existing FROM cleanpay_native_order_rehearsal.dispatch d
  WHERE d.connector = p_connector AND d.account_id = p_account AND d.operation_id = p_operation;
  IF NOT FOUND THEN
    -- Different operation or reused claim token: return no other order details.
    RETURN QUERY SELECT 'DO_NOT_RESEND'::text, NULL::bigint;
  ELSIF (existing.plan_id, existing.duration_days, existing.amount_minor, existing.currency)
        IS DISTINCT FROM (p_plan, p_days, p_minor, p_currency) THEN
    RETURN QUERY SELECT 'REQUEST_CONFLICT'::text, NULL::bigint;
  ELSIF existing.state = 'ORDER_CONFIRMED' THEN
    RETURN QUERY SELECT 'ALREADY_CONFIRMED'::text, existing.order_id;
  ELSE
    RETURN QUERY SELECT 'DO_NOT_RESEND'::text, NULL::bigint;
  END IF;
END $$;

CREATE FUNCTION cleanpay_native_order_rehearsal.mark_unknown(
  p_connector text, p_account integer, p_operation uuid, p_claim uuid
) RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  UPDATE cleanpay_native_order_rehearsal.dispatch d
    SET state = 'OUTCOME_UNKNOWN'
  WHERE d.connector = p_connector AND d.account_id = p_account AND d.operation_id = p_operation
    AND d.claim_id = p_claim AND d.state = 'DISPATCHING';
  RETURN FOUND;
END $$;

-- Only the original dispatch owner may bind the order to this operation.
-- Inputs must originate from the authenticated direct receipt and an own-order read;
-- equal amounts in order history or timestamps alone are never evidence.
CREATE FUNCTION cleanpay_native_order_rehearsal.confirm_direct_receipt(
  p_connector text, p_account integer, p_operation uuid, p_claim uuid,
  p_order bigint, p_plan integer, p_days integer, p_minor bigint, p_currency text
) RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF p_order IS NULL OR p_order < 1 OR p_order > 9007199254740991 THEN RETURN false; END IF;
  UPDATE cleanpay_native_order_rehearsal.dispatch d
    SET state = 'ORDER_CONFIRMED', order_id = p_order
  WHERE d.connector = p_connector AND d.account_id = p_account AND d.operation_id = p_operation
    AND d.claim_id = p_claim AND d.state IN ('DISPATCHING', 'OUTCOME_UNKNOWN')
    AND (d.plan_id, d.duration_days, d.amount_minor, d.currency)
      = (p_plan, p_days, p_minor, p_currency);
  RETURN FOUND;
EXCEPTION
  WHEN unique_violation THEN RETURN false;
END $$;
