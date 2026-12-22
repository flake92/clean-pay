-- Derivative fixture only, installed by the isolated lifecycle scenario instead of the original journal.
-- Rehearsal only. Install and freeze the separate NEW/RENEW journals first; do not run cross-kind writers concurrently.
CREATE SCHEMA cleanpay_native_change_rehearsal;
REVOKE ALL ON SCHEMA cleanpay_native_change_rehearsal FROM PUBLIC;

CREATE TABLE cleanpay_native_change_rehearsal.dispatch (
  connector text NOT NULL CHECK (connector ~ '^[a-z][a-z0-9-]{0,62}$'),
  account_id integer NOT NULL CHECK (account_id > 0),
  operation_id uuid NOT NULL,
  claim_id uuid NOT NULL UNIQUE,
  target_subscription_id integer NOT NULL CHECK (target_subscription_id > 0),
  plan_id integer NOT NULL CHECK (plan_id > 0),
  duration_days integer NOT NULL CHECK (duration_days > 0),
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  currency text NOT NULL CHECK (currency IN ('USD', 'RUB')),
  state text NOT NULL DEFAULT 'DISPATCHING' CHECK (state IN ('DISPATCHING', 'OUTCOME_UNKNOWN', 'ORDER_CONFIRMED')),
  applied_at timestamptz CHECK (applied_at IS NULL OR state = 'ORDER_CONFIRMED'),
  order_id bigint CHECK (order_id BETWEEN 1 AND 9007199254740991),
  UNIQUE (connector, order_id),
  CHECK ((state = 'ORDER_CONFIRMED') = (order_id IS NOT NULL)),
  PRIMARY KEY (connector, account_id, operation_id)
);
CREATE UNIQUE INDEX one_unsettled_target
  ON cleanpay_native_change_rehearsal.dispatch (connector, target_subscription_id)
  WHERE applied_at IS NULL;

CREATE FUNCTION cleanpay_native_change_rehearsal.lookup(
  p_connector text, p_account integer, p_operation uuid, p_target integer,
  p_plan integer, p_days integer, p_minor bigint, p_currency text
) RETURNS TABLE(decision text, confirmed_order_id bigint)
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE existing cleanpay_native_change_rehearsal.dispatch%ROWTYPE;
BEGIN
  IF EXISTS (
    SELECT 1 FROM cleanpay_native_order_rehearsal.dispatch d
    WHERE (d.connector, d.account_id, d.operation_id) = (p_connector, p_account, p_operation)
  ) OR EXISTS (
    SELECT 1 FROM cleanpay_native_renewal_rehearsal.dispatch d
    WHERE (d.connector, d.account_id, d.operation_id) = (p_connector, p_account, p_operation)
  ) THEN RETURN QUERY SELECT 'REQUEST_CONFLICT'::text, NULL::bigint; RETURN; END IF;
  SELECT d.* INTO existing FROM cleanpay_native_change_rehearsal.dispatch d
  WHERE (d.connector, d.account_id, d.operation_id) = (p_connector, p_account, p_operation);
  IF FOUND THEN
    IF (existing.target_subscription_id, existing.plan_id, existing.duration_days, existing.amount_minor, existing.currency)
        IS DISTINCT FROM (p_target, p_plan, p_days, p_minor, p_currency)
    THEN RETURN QUERY SELECT 'REQUEST_CONFLICT'::text, NULL::bigint;
    ELSIF existing.state = 'ORDER_CONFIRMED' THEN RETURN QUERY SELECT 'ALREADY_CONFIRMED'::text, existing.order_id;
    ELSE RETURN QUERY SELECT 'DO_NOT_RESEND'::text, NULL::bigint;
    END IF;
  ELSIF EXISTS (
    SELECT 1 FROM cleanpay_native_change_rehearsal.dispatch d
    WHERE (d.connector, d.target_subscription_id) = (p_connector, p_target) AND d.applied_at IS NULL
  ) OR EXISTS (
    SELECT 1 FROM cleanpay_native_renewal_rehearsal.dispatch d
    WHERE (d.connector, d.target_subscription_id) = (p_connector, p_target) AND d.applied_at IS NULL
  ) THEN RETURN QUERY SELECT 'DO_NOT_RESEND'::text, NULL::bigint;
  ELSE RETURN QUERY SELECT 'MISSING'::text, NULL::bigint;
  END IF;
END $$;

CREATE FUNCTION cleanpay_native_change_rehearsal.claim(
  p_connector text, p_account integer, p_operation uuid, p_claim uuid, p_target integer,
  p_plan integer, p_days integer, p_minor bigint, p_currency text
) RETURNS TABLE(decision text, confirmed_order_id bigint)
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE prior text;
BEGIN
  SELECT l.decision INTO STRICT prior FROM cleanpay_native_change_rehearsal.lookup(
    p_connector, p_account, p_operation, p_target, p_plan, p_days, p_minor, p_currency) l;
  IF prior = 'MISSING' THEN
    INSERT INTO cleanpay_native_change_rehearsal.dispatch
      (connector, account_id, operation_id, claim_id, target_subscription_id, plan_id, duration_days, amount_minor, currency)
    VALUES (p_connector, p_account, p_operation, p_claim, p_target, p_plan, p_days, p_minor, p_currency)
    ON CONFLICT DO NOTHING;
    IF FOUND THEN RETURN QUERY SELECT 'DISPATCH_ONCE'::text, NULL::bigint; RETURN; END IF;
  END IF;
  RETURN QUERY SELECT CASE WHEN l.decision = 'MISSING' THEN 'DO_NOT_RESEND' ELSE l.decision END, l.confirmed_order_id
  FROM cleanpay_native_change_rehearsal.lookup(
    p_connector, p_account, p_operation, p_target, p_plan, p_days, p_minor, p_currency) l;
END $$;

CREATE FUNCTION cleanpay_native_change_rehearsal.mark_unknown(
  p_connector text, p_account integer, p_operation uuid, p_claim uuid
) RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  UPDATE cleanpay_native_change_rehearsal.dispatch d SET state = 'OUTCOME_UNKNOWN'
  WHERE (d.connector, d.account_id, d.operation_id, d.claim_id) = (p_connector, p_account, p_operation, p_claim)
    AND d.state = 'DISPATCHING';
  RETURN FOUND;
END $$;

CREATE FUNCTION cleanpay_native_change_rehearsal.confirm_direct_receipt(
  p_connector text, p_account integer, p_operation uuid, p_claim uuid, p_order bigint,
  p_target integer, p_plan integer, p_days integer, p_minor bigint, p_currency text
) RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF p_order IS NULL OR p_order < 1 OR p_order > 9007199254740991 OR EXISTS (
    SELECT 1 FROM cleanpay_native_order_rehearsal.dispatch d WHERE (d.connector, d.order_id) = (p_connector, p_order)
  ) OR EXISTS (
    SELECT 1 FROM cleanpay_native_renewal_rehearsal.dispatch d WHERE (d.connector, d.order_id) = (p_connector, p_order)
  ) THEN RETURN false; END IF;
  UPDATE cleanpay_native_change_rehearsal.dispatch d SET state = 'ORDER_CONFIRMED', order_id = p_order
  WHERE (d.connector, d.account_id, d.operation_id, d.claim_id) = (p_connector, p_account, p_operation, p_claim)
    AND d.state IN ('DISPATCHING', 'OUTCOME_UNKNOWN')
    AND (d.target_subscription_id, d.plan_id, d.duration_days, d.amount_minor, d.currency)
      = (p_target, p_plan, p_days, p_minor, p_currency);
  RETURN FOUND;
EXCEPTION WHEN unique_violation THEN RETURN false;
END $$;
