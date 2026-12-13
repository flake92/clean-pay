-- Private synthetic staging lookup. Install only under the explicit scoped
-- NOLOGIN schema owner in the isolated paired database. No public raw code API.
CREATE SCHEMA cp_ref_alias_staging;
REVOKE ALL ON SCHEMA cp_ref_alias_staging FROM PUBLIC;

CREATE TABLE cp_ref_alias_staging.approval (
  generation bigint PRIMARY KEY CHECK (generation > 0),
  cabinet_origin text NOT NULL CHECK (cabinet_origin ~ '^https://[a-z0-9][a-z0-9.-]{0,117}[a-z0-9]$'),
  reader_role name NOT NULL,
  active boolean NOT NULL,
  archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[0-9a-f]{64}$'),
  import_sha256 text NOT NULL CHECK (import_sha256 ~ '^[0-9a-f]{64}$' AND import_sha256 <> archive_sha256)
);
CREATE UNIQUE INDEX cp_ref_alias_one_active ON cp_ref_alias_staging.approval ((active)) WHERE active;

CREATE TABLE cp_ref_alias_staging.binding (
  generation bigint NOT NULL REFERENCES cp_ref_alias_staging.approval(generation),
  code_digest bytea NOT NULL CHECK (octet_length(code_digest)=32),
  source_owner integer NOT NULL CHECK (source_owner > 0),
  target_owner integer NOT NULL CHECK (target_owner > 0),
  target_code text NOT NULL CHECK (target_code ~ '^[A-Za-z0-9]{3,16}$'),
  enabled boolean NOT NULL,
  PRIMARY KEY (generation,code_digest),
  UNIQUE (generation,source_owner),
  UNIQUE (generation,target_owner),
  UNIQUE (generation,target_code)
);
REVOKE ALL ON ALL TABLES IN SCHEMA cp_ref_alias_staging FROM PUBLIC;

CREATE FUNCTION cp_ref_alias_staging.lookup_code(p_generation bigint,p_origin text,p_digest bytea)
RETURNS text
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path=pg_catalog
AS $lookup$
  SELECT b.target_code FROM cp_ref_alias_staging.approval a
    JOIN cp_ref_alias_staging.binding b ON b.generation=a.generation
    JOIN public.users u ON u.id=b.target_owner
  WHERE a.generation=p_generation AND a.active AND b.enabled
    AND a.cabinet_origin=p_origin AND a.reader_role=SESSION_USER
    AND octet_length(p_digest)=32 AND b.code_digest=p_digest
    AND NOT u.is_blocked AND u.deleted_at IS NULL
    AND u.referral_code COLLATE "C"=b.target_code COLLATE "C"
$lookup$;
REVOKE ALL ON FUNCTION cp_ref_alias_staging.lookup_code(bigint,text,bytea) FROM PUBLIC;
