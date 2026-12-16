-- Prototype only: no RemnaShop production table, credentials, or panel calls.
CREATE TABLE cp_intent_lab.expiry_dispatch (
    operation uuid PRIMARY KEY,
    panel_id integer NOT NULL CHECK (panel_id>0),
    due_at timestamptz NOT NULL,
    state text NOT NULL CHECK (state IN ('RESERVED','REVIEW','CONFIRMED'))
);
CREATE UNIQUE INDEX one_unresolved_expiry ON cp_intent_lab.expiry_dispatch(panel_id) WHERE state<>'CONFIRMED';
CREATE FUNCTION cp_intent_lab.claim_expiry_lab(p_operation uuid,p_panel integer,p_due timestamptz)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog AS $fn$
BEGIN
 IF p_operation IS NULL OR p_panel IS NULL OR p_panel<=0 OR p_due IS NULL OR NOT isfinite(p_due)
 OR p_due>=statement_timestamp() THEN RETURN 'NOT_APPROVED'; END IF;
 PERFORM pg_advisory_xact_lock(1329210734,p_panel);
 IF EXISTS (SELECT 1 FROM cp_intent_lab.expiry_dispatch e WHERE e.operation=p_operation)
 THEN RETURN 'DO_NOT_RESEND'; END IF;
 IF EXISTS (SELECT 1 FROM cp_intent_lab.expiry_dispatch e WHERE e.panel_id=p_panel AND e.state<>'CONFIRMED')
 OR EXISTS (SELECT 1 FROM cp_intent_lab.journal r WHERE r.panel_id=p_panel AND r.state IN ('RESERVED','REVIEW'))
 THEN RETURN 'WAIT_REVIEW'; END IF;
 INSERT INTO cp_intent_lab.expiry_dispatch VALUES(p_operation,p_panel,p_due,'RESERVED') ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN 'DO_NOT_RESEND'; END IF;
 RETURN 'DISPATCH_ONCE';
END $fn$;
-- Exact lock key and journal table from the native rehearsal; this is a fixture claim,
-- not the production paid-renew function. Approval, owner/idempotency and actual write checks stay upstream.
CREATE FUNCTION cp_intent_lab.claim_renew_lab(p_operation uuid,p_panel integer)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog AS $fn$
BEGIN
 IF p_operation IS NULL OR p_panel IS NULL OR p_panel<=0 THEN RETURN 'NOT_APPROVED'; END IF;
 PERFORM pg_advisory_xact_lock(1329210734,p_panel);
 IF NOT EXISTS (SELECT 1 FROM cp_intent_lab.approved a
      WHERE a.operation=p_operation AND a.panel_id=p_panel AND a.source='renew')
 THEN RETURN 'NOT_APPROVED'; END IF;
 IF EXISTS (SELECT 1 FROM cp_intent_lab.journal r WHERE r.operation=p_operation)
 THEN RETURN 'DO_NOT_RESEND'; END IF;
 IF EXISTS (SELECT 1 FROM cp_intent_lab.expiry_dispatch e WHERE e.panel_id=p_panel AND e.state<>'CONFIRMED')
 OR EXISTS (SELECT 1 FROM cp_intent_lab.journal r WHERE r.panel_id=p_panel AND r.state IN ('RESERVED','REVIEW'))
 THEN RETURN 'WAIT_REVIEW'; END IF;
 INSERT INTO cp_intent_lab.journal(operation,panel_id,state) VALUES(p_operation,p_panel,'RESERVED');
 RETURN 'DISPATCH_ONCE';
END $fn$;
REVOKE ALL ON FUNCTION cp_intent_lab.claim_expiry_lab(uuid,integer,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION cp_intent_lab.claim_renew_lab(uuid,integer) FROM PUBLIC;
