ALTER TABLE cp_intent_lab.approved_addon
  ADD COLUMN approved_type text NOT NULL,
  ADD COLUMN approved_amount int NOT NULL CHECK (approved_amount>0);
ALTER TABLE cp_intent_lab.addon_wait DROP CONSTRAINT addon_wait_state_check;
ALTER TABLE cp_intent_lab.addon_wait ADD CONSTRAINT addon_wait_state_check
  CHECK (state IN ('WAITING','CLAIMED','REVIEW','CONFIRMED','SCOPE_REVIEW'));
CREATE FUNCTION cp_intent_lab.claim_bound_addon_lab(key text)
RETURNS TABLE(outcome text, chosen_sub int, chosen_addon int)
LANGUAGE plpgsql SET search_path=pg_catalog AS $fn$
DECLARE a cp_intent_lab.approved_addon%ROWTYPE; st text; valid boolean;
BEGIN
 SELECT * INTO a FROM cp_intent_lab.approved_addon x WHERE x.k=key;
 IF NOT FOUND THEN RETURN QUERY SELECT 'NOT_APPROVED'::text,NULL::int,NULL::int; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(1329210734,a.panel_id);
 SELECT w.state INTO st FROM cp_intent_lab.addon_wait w WHERE w.k=key AND w.panel_id=a.panel_id FOR UPDATE;
 IF NOT FOUND THEN RETURN QUERY SELECT 'NOT_APPROVED'::text,NULL::int,NULL::int; RETURN; END IF;
 IF st<>'WAITING' THEN RETURN QUERY SELECT 'DO_NOT_RESEND'::text,NULL::int,NULL::int; RETURN; END IF;
 SELECT true INTO valid FROM public.subscriptions s JOIN public.addons d ON d.id=a.addon_id
    WHERE s.id=a.sub_id AND s.user_id=a.owner_id AND s.remnawave_user_id=a.panel_id
      AND s.status::text<>'DELETED' AND d.type::text=a.approved_type AND d.amount=a.approved_amount
    FOR SHARE OF s,d;
 IF NOT FOUND THEN
     UPDATE cp_intent_lab.addon_wait w SET state='SCOPE_REVIEW' WHERE w.k=key AND w.state='WAITING';
     RETURN QUERY SELECT 'STALE_SCOPE'::text,NULL::int,NULL::int; RETURN;
 END IF;
 st=cp_intent_lab.claim_addon_lab(a.k,a.panel_id);
 IF st='DISPATCH_ONCE' THEN RETURN QUERY SELECT st,a.sub_id,a.addon_id;
 ELSE RETURN QUERY SELECT st,NULL::int,NULL::int; END IF;
END $fn$;
REVOKE ALL ON FUNCTION cp_intent_lab.claim_bound_addon_lab(text) FROM PUBLIC;
