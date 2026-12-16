-- Synthetic state machine; not a production migration or an upstream proof source.
CREATE SCHEMA cleanpay_subscription_lifecycle_rehearsal;
REVOKE ALL ON SCHEMA cleanpay_subscription_lifecycle_rehearsal FROM PUBLIC;

CREATE TABLE cleanpay_subscription_lifecycle_rehearsal.attempt (
  connector text NOT NULL CHECK (connector ~ '^[a-z][a-z0-9-]{0,62}$'),
  target integer NOT NULL CHECK (target > 0),
  owner_id integer NOT NULL CHECK (owner_id > 0),
  operation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('RENEW', 'CHANGE')),
  state text NOT NULL CHECK (state IN ('active', 'blocked', 'applied')),
  confirmed_order integer CHECK (confirmed_order > 0),
  CHECK ((state = 'applied') = (confirmed_order IS NOT NULL)),
  PRIMARY KEY (connector, owner_id, operation_id),
  UNIQUE (connector, confirmed_order)
);
CREATE UNIQUE INDEX one_active_writer
  ON cleanpay_subscription_lifecycle_rehearsal.attempt (connector, target)
  WHERE state = 'active';

CREATE FUNCTION cleanpay_subscription_lifecycle_rehearsal.reserve(
  p_connector text, p_target integer, p_owner integer, p_operation uuid, p_kind text
) RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO cleanpay_subscription_lifecycle_rehearsal.attempt
    (connector,target,owner_id,operation_id,kind,state)
  VALUES (p_connector,p_target,p_owner,p_operation,p_kind,'active')
  ON CONFLICT DO NOTHING;
  IF FOUND THEN RETURN true; END IF;
  -- Persist the losing key even after the active writer is cleared.
  INSERT INTO cleanpay_subscription_lifecycle_rehearsal.attempt
    (connector,target,owner_id,operation_id,kind,state)
  VALUES (p_connector,p_target,p_owner,p_operation,p_kind,'blocked')
  ON CONFLICT DO NOTHING;
  RETURN false;
END $$;

CREATE FUNCTION cleanpay_subscription_lifecycle_rehearsal.settle_applied(
  p_connector text, p_target integer, p_owner integer, p_operation uuid, p_kind text, p_order integer
) RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  UPDATE cleanpay_subscription_lifecycle_rehearsal.attempt
    SET state='applied', confirmed_order=p_order
  WHERE connector=p_connector AND target=p_target AND owner_id=p_owner
    AND operation_id=p_operation AND kind=p_kind AND state='active';
  RETURN FOUND;
END $$;
