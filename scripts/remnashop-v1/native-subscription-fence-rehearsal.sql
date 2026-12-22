-- Rehearsal only. Withhold calls across renewal and plan change for one subscription.
-- The reservation is durable and never rearmed. It carries no readable receipt for a competing operation.
CREATE SCHEMA cleanpay_subscription_fence_rehearsal;
REVOKE ALL ON SCHEMA cleanpay_subscription_fence_rehearsal FROM PUBLIC;

CREATE TABLE cleanpay_subscription_fence_rehearsal.reservation (
  connector text NOT NULL CHECK (connector ~ '^[a-z][a-z0-9-]{0,62}$'),
  target_subscription_id integer NOT NULL CHECK (target_subscription_id > 0),
  account_id integer NOT NULL CHECK (account_id > 0),
  operation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('RENEW', 'CHANGE')),
  PRIMARY KEY (connector, target_subscription_id),
  UNIQUE (connector, account_id, operation_id)
);

CREATE FUNCTION cleanpay_subscription_fence_rehearsal.reserve(
  p_connector text, p_target integer, p_account integer, p_operation uuid, p_kind text
) RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO cleanpay_subscription_fence_rehearsal.reservation
    (connector,target_subscription_id,account_id,operation_id,kind)
  VALUES (p_connector,p_target,p_account,p_operation,p_kind)
  ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;
