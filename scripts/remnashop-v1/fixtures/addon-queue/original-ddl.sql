CREATE SCHEMA cp_intent_lab;
REVOKE ALL ON SCHEMA cp_intent_lab FROM PUBLIC;
CREATE TABLE cp_intent_lab.approved (
    operation uuid PRIMARY KEY,
    source text NOT NULL CHECK (source IN ('gift','renew','admin','change','promo','referral')),
    sub_id integer NOT NULL,
    owner_id integer NOT NULL,
    panel_id integer NOT NULL CHECK (panel_id>0),
    before_end timestamptz NOT NULL CHECK (isfinite(before_end)),
    requested_end timestamptz NOT NULL CHECK (isfinite(requested_end) AND (requested_end>before_end OR source='change'))
);
CREATE TABLE cp_intent_lab.journal (
    operation uuid PRIMARY KEY REFERENCES cp_intent_lab.approved(operation),
    panel_id integer NOT NULL,
    state text NOT NULL CHECK (state IN ('RESERVED','CONFIRMED','REVIEW')),
    reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    observed_end timestamptz,
    CHECK ((state = 'RESERVED') = (observed_end IS NULL))
);
CREATE UNIQUE INDEX one_unresolved_per_panel
    ON cp_intent_lab.journal(panel_id) WHERE state IN ('RESERVED','REVIEW');
