-- Aggregate preflight for paired 0064/1058 staging. No credentials or codes are emitted.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path=pg_catalog;
SET LOCAL row_security=off;
SET LOCAL statement_timeout='15s';
SET LOCAL lock_timeout='2s';
DO $scope$
BEGIN
 IF (
    SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('legacy','public') AND c.relname IN ('users','alembic_version')
      AND c.relkind='r' AND c.relpersistence='p' AND NOT c.relhassubclass
 ) <> 4 THEN RAISE EXCEPTION 'expected ordinary paired staging user tables'; END IF;
 IF (SELECT array_agg(v.version_num::text) FROM (SELECT version_num FROM legacy.alembic_version LIMIT 2) v)
 IS DISTINCT FROM ARRAY['0064']::text[]
 OR (SELECT array_agg(v.version_num::text) FROM (SELECT version_num FROM public.alembic_version LIMIT 2) v)
 IS DISTINCT FROM ARRAY['1058']::text[]
 THEN RAISE EXCEPTION 'expected exact paired staging revisions 0064 and 1058'; END IF;
 IF (
   SELECT count(*) FROM pg_attribute a
   JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname IN ('legacy','public') AND c.relname='users' AND a.attname='referral_code'
     AND a.attnum>0 AND NOT a.attisdropped AND a.atttypid='pg_catalog.varchar'::regtype AND a.atttypmod>4
 ) <> 2 THEN RAISE EXCEPTION 'unsupported referral-code column definitions'; END IF;
END $scope$;
WITH limits AS (
 SELECT max(a.atttypmod - 4) FILTER (WHERE n.nspname='legacy') AS source_limit,
        max(a.atttypmod - 4) FILTER (WHERE n.nspname='public') AS target_limit
 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname IN ('legacy','public') AND c.relname='users' AND a.attname='referral_code'
   AND a.attnum>0 AND NOT a.attisdropped
),
codes AS MATERIALIZED (
 SELECT char_length(referral_code) AS code_length, merged_into_user_id IS NOT NULL AS merged
 FROM legacy.users LIMIT 100001
)
SELECT CASE WHEN count(*)>100000 THEN
 jsonb_build_object('result','blocked','reason','row-cap-exceeded')
 ELSE jsonb_build_object(
   'result',CASE WHEN count(*) FILTER(WHERE NOT merged AND code_length>target_limit)>0 THEN 'blocked' ELSE 'width-compatible-only' END,
   'source_column_limit',source_limit,'target_column_limit',target_limit,
   'source_accounts',count(*),
   'live_codes_too_long',count(*) FILTER(WHERE NOT merged AND code_length>target_limit),
   'merged_codes_too_long',count(*) FILTER(WHERE merged AND code_length>target_limit),
   'longest_live_code',COALESCE(max(code_length) FILTER(WHERE NOT merged),0)
 ) END AS referral_code_width_preflight
FROM codes CROSS JOIN limits GROUP BY source_limit,target_limit;
ROLLBACK;
