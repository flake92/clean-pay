-- Disposable contract test; not integrated into Taskiq or a production database.
CREATE TABLE cp_intent_lab.approved_addon (
  k text PRIMARY KEY, owner_id int NOT NULL, sub_id int NOT NULL, panel_id int NOT NULL, addon_id int NOT NULL,
  CHECK (length(k) BETWEEN 1 AND 100 AND owner_id>0 AND sub_id>0 AND panel_id>0 AND addon_id>0)
);
CREATE TABLE cp_intent_lab.addon_wait (
  k text PRIMARY KEY REFERENCES cp_intent_lab.approved_addon(k), panel_id int NOT NULL,
  state text NOT NULL CHECK(state IN ('WAITING','CLAIMED','REVIEW','CONFIRMED'))
);
CREATE UNIQUE INDEX one_addon_inflight ON cp_intent_lab.addon_wait(panel_id) WHERE state IN ('CLAIMED','REVIEW');
CREATE FUNCTION cp_intent_lab.defer_addon_lab(key text, who int, sub int, addon int)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog AS $fn$
DECLARE a cp_intent_lab.approved_addon%ROWTYPE;
BEGIN
 SELECT * INTO a FROM cp_intent_lab.approved_addon x WHERE x.k=key;
 IF NOT FOUND OR a.owner_id IS DISTINCT FROM who OR a.sub_id IS DISTINCT FROM sub
   OR a.addon_id IS DISTINCT FROM addon THEN RETURN 'NOT_APPROVED'; END IF;
 INSERT INTO cp_intent_lab.addon_wait VALUES(a.k,a.panel_id,'WAITING') ON CONFLICT DO NOTHING;
 RETURN 'RECORDED';
END $fn$;
CREATE FUNCTION cp_intent_lab.claim_addon_lab(key text,panel int)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog AS $fn$
DECLARE prior text;
BEGIN
 IF panel IS NULL OR panel<1 THEN RETURN 'NOT_APPROVED'; END IF;
 PERFORM pg_advisory_xact_lock(1329210734,panel);
 SELECT w.state INTO prior FROM cp_intent_lab.addon_wait w WHERE w.k=key AND w.panel_id=panel FOR UPDATE;
 IF NOT FOUND THEN RETURN 'NOT_APPROVED'; END IF;
 IF prior<>'WAITING' THEN RETURN 'DO_NOT_RESEND'; END IF;
 IF EXISTS (SELECT 1 FROM cp_intent_lab.journal r WHERE r.panel_id=panel AND r.state IN ('RESERVED','REVIEW'))
 OR EXISTS (SELECT 1 FROM cp_intent_lab.expiry_dispatch e WHERE e.panel_id=panel AND e.state<>'CONFIRMED')
 OR EXISTS (SELECT 1 FROM cp_intent_lab.addon_wait w WHERE w.panel_id=panel AND w.state IN ('CLAIMED','REVIEW'))
 THEN RETURN 'WAIT_REVIEW'; END IF;
 UPDATE cp_intent_lab.addon_wait w SET state='CLAIMED' WHERE w.k=key AND w.panel_id=panel;
 RETURN 'DISPATCH_ONCE';
END $fn$;
REVOKE ALL ON FUNCTION cp_intent_lab.defer_addon_lab(text,int,int,int) FROM PUBLIC;
REVOKE ALL ON FUNCTION cp_intent_lab.claim_addon_lab(text,int) FROM PUBLIC;
