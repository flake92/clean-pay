-- For a verified staging sidecar only. No application deployment or Prisma
-- migration installs this table. The app needs SELECT-only on the named relation,
-- a separate provisioner owns it. This table deliberately contains no code.
CREATE SCHEMA cleanpay_gift_sidecar;
REVOKE ALL ON SCHEMA cleanpay_gift_sidecar FROM PUBLIC;
CREATE TABLE cleanpay_gift_sidecar.owner_metadata (
 provider_origin text NOT NULL CHECK (provider_origin ~ '^https://[a-z0-9.-]+(:[0-9]{1,5})?$'),
 owner_id integer NOT NULL CHECK (owner_id > 0),
 public_ref text NOT NULL CHECK (public_ref ~ '^[A-Za-z0-9_-]{20,128}$'),
 state text NOT NULL CHECK (state IN ('AVAILABLE','HISTORICAL_HOLD','EXPIRED','UNAVAILABLE')),
 duration_days integer NOT NULL CHECK (duration_days >= 0),
 plan_name text NOT NULL CHECK (length(plan_name) BETWEEN 1 AND 120),
 expires_at timestamptz,
 PRIMARY KEY (provider_origin, public_ref)
);
CREATE INDEX owner_metadata_lookup ON cleanpay_gift_sidecar.owner_metadata(provider_origin, owner_id, public_ref);
REVOKE ALL ON cleanpay_gift_sidecar.owner_metadata FROM PUBLIC;
