-- Read-only paired staging diagnostic; never infers, changes, or initializes
-- the live billing anchor. Pass the anchor actually selected by the importer.
\set ON_ERROR_STOP on
\if :{?expected_anchor}
\else
\set expected_anchor ''
\endif
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path=pg_catalog;
SET LOCAL row_security=off;
SET LOCAL statement_timeout='15s';
SET LOCAL lock_timeout='2s';
DO $scope$
BEGIN
 IF (
    SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind='r' AND c.relpersistence='p' AND NOT c.relhassubclass AND
    ((n.nspname='legacy' AND c.relname IN ('alembic_version','plan_durations','plan_prices'))
      OR (n.nspname='public' AND c.relname IN ('alembic_version','plan_durations','plan_price_overrides','pricing_settings')))
 )<>7 THEN RAISE EXCEPTION 'expected ordinary paired staging catalog relations'; END IF;
 IF (SELECT array_agg(v.version_num::text) FROM (SELECT version_num FROM legacy.alembic_version LIMIT 2)v)
  IS DISTINCT FROM ARRAY['0064']::text[] OR
    (SELECT array_agg(v.version_num::text) FROM (SELECT version_num FROM public.alembic_version LIMIT 2)v)
  IS DISTINCT FROM ARRAY['1058']::text[] THEN RAISE EXCEPTION 'expected exact catalog revisions 0064 and 1058'; END IF;
END $scope$;
WITH
 choice AS MATERIALIZED(SELECT :'expected_anchor'::text AS name),
 anchor AS MATERIALIZED (SELECT anchor_currency::text AS name FROM public.pricing_settings LIMIT 2),
 old_terms AS MATERIALIZED (SELECT id,plan_id,days FROM legacy.plan_durations LIMIT 100001),
 new_terms AS MATERIALIZED (SELECT id,plan_id,days,base_price FROM public.plan_durations LIMIT 100001),
 old_prices AS MATERIALIZED (SELECT plan_duration_id,currency::text AS currency,price FROM legacy.plan_prices LIMIT 100001),
 overrides AS MATERIALIZED (SELECT plan_duration_id,currency::text AS currency,price FROM public.plan_price_overrides LIMIT 100001),
 new_prices AS (
  SELECT id AS plan_duration_id,(SELECT name FROM choice) AS currency,base_price AS price FROM new_terms
  UNION ALL SELECT plan_duration_id,currency,price FROM overrides
 ),
 facts AS (
  SELECT
   (SELECT name FROM choice) AS expected,
   (SELECT CASE WHEN count(*)=1 THEN min(name) END FROM anchor) AS actual,
   (SELECT count(*) FROM anchor)::int AS anchor_rows,
   (SELECT count(*) FROM old_terms)::int AS old_term_rows,
   (SELECT count(*) FROM new_terms)::int AS new_term_rows,
   (SELECT count(*) FROM old_prices)::int AS old_price_rows,
   (SELECT count(*) FROM overrides)::int AS override_rows,
   (SELECT count(*) FROM (
      SELECT t.id FROM old_terms t LEFT JOIN old_prices p
       ON p.plan_duration_id=t.id AND p.currency=(SELECT name FROM choice)
      GROUP BY t.id HAVING count(p.plan_duration_id)<>1
   ) unanchored)::int AS source_anchor_gaps,
   EXISTS (SELECT id,plan_id,days FROM old_terms EXCEPT ALL SELECT id,plan_id,days FROM new_terms)
     OR EXISTS(SELECT id,plan_id,days FROM new_terms EXCEPT ALL SELECT id,plan_id,days FROM old_terms) AS term_drift,
   EXISTS(TABLE old_prices EXCEPT ALL TABLE new_prices) OR EXISTS(TABLE new_prices EXCEPT ALL TABLE old_prices)
     AS price_drift,
   EXISTS(SELECT FROM overrides WHERE currency=(SELECT name FROM choice)) AS anchor_override
 )
SELECT jsonb_build_object(
 'result',CASE WHEN reason IS NULL THEN 'catalog-anchor-parity-only' ELSE 'blocked' END,
 'reason',reason,'expected_anchor',CASE WHEN expected IN ('RUB','USD') THEN expected END,
 'actual_anchor',actual,'pricing_setting_rows_capped',anchor_rows,'legacy_terms',old_term_rows,
 'target_terms',new_term_rows,'source_price_rows',old_price_rows,
 'source_anchor_gaps',source_anchor_gaps,'term_drift',term_drift,'price_drift',price_drift
) FROM (
 SELECT *, CASE
  WHEN expected NOT IN ('RUB','USD') THEN 'explicit-supported-anchor-required'
  WHEN greatest(old_term_rows,new_term_rows,old_price_rows,override_rows)>100000 THEN 'row-cap-exceeded'
  WHEN anchor_rows<>1 THEN 'single-persisted-anchor-required'
  WHEN actual IS DISTINCT FROM expected THEN 'persisted-anchor-mismatch'
  WHEN old_term_rows=0 OR old_price_rows=0 THEN 'empty-catalog-unverified'
  WHEN source_anchor_gaps<>0 OR term_drift OR price_drift OR anchor_override THEN 'catalog-price-or-term-drift'
  END AS reason
 FROM facts
) ranked;
ROLLBACK;