\set ON_ERROR_STOP on
-- Diagnostic only. Expected database and a declared writer group are required.
-- Stopping all entry points and checking other roles/services are separate gates.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path=pg_catalog;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='2s';
WITH RECURSIVE writer_scope(oid) AS (
 SELECT r.oid FROM pg_roles r WHERE r.rolname::text=:'writer_role'
 UNION
 SELECT m.member FROM pg_auth_members m JOIN writer_scope w ON m.roleid=w.oid
), scope AS (
 SELECT current_database()=:'expected_database' AS exact_db,
        pg_has_role(current_user,'pg_read_all_stats','MEMBER') AS can_see_stats,
        EXISTS(SELECT 1 FROM writer_scope) AS role_found
), measure AS (
 SELECT
 (SELECT count(*) FROM pg_roles r JOIN writer_scope w ON w.oid=r.oid WHERE r.rolcanlogin) AS writer_logins,
 (SELECT count(*) FROM pg_stat_activity
    WHERE datid=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND pid<>pg_backend_pid() AND backend_type='client backend') AS other_clients,
 (SELECT count(*) FROM pg_prepared_xacts WHERE database=current_database()) AS prepared
)
SELECT CASE
 WHEN NOT exact_db THEN jsonb_build_object('result','blocked','reason','wrong-database')
 WHEN NOT can_see_stats THEN jsonb_build_object('result','blocked','reason','insufficient-statistics-visibility')
 WHEN NOT role_found THEN jsonb_build_object('result','blocked','reason','missing-declared-writer-role')
 ELSE jsonb_build_object('result',CASE WHEN writer_logins+other_clients+prepared=0
  THEN 'no-blockers-in-declared-scope-only' ELSE 'blocked' END,
  'counts',jsonb_build_object('writerLoginRoles',writer_logins,'otherClientSessions',other_clients,'preparedTransactions',prepared),
  'canSwitch',false) END
FROM measure CROSS JOIN scope;
ROLLBACK;
