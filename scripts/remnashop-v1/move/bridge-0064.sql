-- Turns a COPY of the fork database (revision 0064) into an exact stock 0046
-- database, which RemnaShop 1.2 then migrates with its own tested code.
-- One transaction: it either finishes or leaves the copy unchanged.
--
-- SET bridge.database = '<name of the copy>'   required, guards the original
-- SET bridge.accept   = 'code,code:id'         reviewed findings to carry on with: all of a code, or one row
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path = public, pg_catalog;

DO $$
BEGIN
  IF current_setting('bridge.database', true) IS DISTINCT FROM current_database() THEN
    RAISE EXCEPTION 'bridge.database must name this copy (%): never run on the original', current_database();
  END IF;
  IF to_regclass('public.alembic_version') IS NULL
     OR (SELECT string_agg(version_num, ',') FROM alembic_version) IS DISTINCT FROM '0064' THEN
    RAISE EXCEPTION 'expected a fork database at revision 0064';
  END IF;
  IF to_regnamespace('remnashop_fork_archive') IS NOT NULL OR to_regnamespace('legacy') IS NOT NULL THEN
    RAISE EXCEPTION 'this copy was already processed: start again from a fresh copy';
  END IF;
END $$;

-- 1. Keep everything. Later steps only ever change public.
CREATE SCHEMA remnashop_fork_archive;
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('CREATE TABLE remnashop_fork_archive.%I AS TABLE public.%I', t, t);
  END LOOP;
END $$;

-- The mailbox an address reaches, exactly as RemnaShop 1.2 folds provider aliases.
CREATE FUNCTION remnashop_fork_archive.mailbox(address text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN d IN ('gmail.com', 'googlemail.com') THEN replace(l, '.', '') || '@gmail.com'
    WHEN d IN ('yandex.ru', 'ya.ru', 'yandex.com', 'yandex.by', 'yandex.kz', 'yandex.ua') THEN replace(l, '-', '.') || '@yandex.ru'
    WHEN d IN ('icloud.com', 'me.com', 'mac.com') THEN l || '@icloud.com'
    ELSE l || '@' || d END
  FROM (SELECT coalesce(nullif(split_part(regexp_replace(a, '@[^@]*$', ''), '+', 1), ''), regexp_replace(a, '@[^@]*$', '')) AS l,
               regexp_replace(a, '^.*@', '') AS d
        FROM (SELECT lower(btrim(address)) AS a) x) y
$$;

-- Whether a new panel user can be opened under the address: 1.2 always sends it along, and its
-- panel client refuses special-use domains, the panel itself anything but plain Latin addresses.
-- Such a customer would pay and get no subscription.
CREATE FUNCTION remnashop_fork_archive.usable(address text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT a ~ '^[a-z0-9_''+-]+(\.[a-z0-9_''+-]+)*@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$' AND a !~ '''@'
    AND a !~ '\.(arpa|invalid|local|localhost|onion|test)$'
  FROM (SELECT lower(btrim(address)) AS a) x
$$;

-- Days earned and not given: they wait for the customer to buy a plan, or the panel could not even be
-- connected to, so the request never reached it. In 1.2 such days wait on the bonus balance: finish-1.2.sql puts them there.
CREATE VIEW remnashop_fork_archive.waiting_days AS
SELECT * FROM remnashop_fork_archive.referral_rewards WHERE type = 'EXTRA_DAYS' AND NOT is_issued
  AND (state IN ('PENDING', 'RETRY_WAITING') OR state = 'MANUAL_REQUIRED'
    AND last_error IN ('EXTRA_DAYS_AMBIGUOUS_CONNECTERROR', 'EXTRA_DAYS_AMBIGUOUS_CONNECTTIMEOUT'));

-- 2. Everything the stock transfer would lose, misread or turn into money.
CREATE TABLE remnashop_fork_archive.findings (code text NOT NULL, ref text NOT NULL, user_id integer, detail text NOT NULL);

INSERT INTO remnashop_fork_archive.findings
SELECT 'undelivered_payment', 'transaction ' || id, user_id, format('%s, delivery %s', status, fulfillment_status)
FROM transactions WHERE fulfillment_status IN ('PROCESSING', 'MANUAL_REQUIRED')
  AND fulfillment_last_error IS DISTINCT FROM 'LEGACY_COMPLETED_WITHOUT_PROOF'
UNION ALL
-- The fork's update 0049 put this mark on every payment made before it, delivered or not.
-- Name only those whose customer never had a subscription as long as the paid term.
SELECT 'old_payment', 'transaction ' || t.id, t.user_id, format('%s, no subscription covers the paid term', t.status)
FROM transactions t WHERE t.fulfillment_last_error = 'LEGACY_COMPLETED_WITHOUT_PROOF' AND t.fulfillment_status = 'MANUAL_REQUIRED'
  AND NOT EXISTS (SELECT FROM subscriptions s WHERE s.user_id = t.user_id
    AND (coalesce((t.plan_snapshot ->> 'duration')::integer, 0) <= 0
      OR s.expire_at >= t.created_at + make_interval(days => (t.plan_snapshot ->> 'duration')::integer - 1)))
UNION ALL
SELECT 'unsettled_operation', 'payment_operation ' || id, user_id, status
FROM payment_operations WHERE status <> 'SUCCEEDED'
UNION ALL
-- Paid late, such an order would be delivered as an ordinary purchase.
SELECT 'open_order', 'transaction ' || id, user_id, format('%s created %s', purchase_type, created_at)
FROM transactions WHERE status = 'PENDING' AND created_at > now() - interval '24 hours'
UNION ALL
SELECT 'owed_reward', 'referral_reward ' || id, user_id, state::text
FROM referral_rewards WHERE state NOT IN ('ISSUED', 'SUPERSEDED')
  AND id NOT IN (SELECT id FROM remnashop_fork_archive.waiting_days)
UNION ALL
SELECT 'waiting_reward', 'referral_reward ' || id, user_id, amount || ' days'
FROM remnashop_fork_archive.waiting_days
UNION ALL
-- 1.2 keeps one account per mailbox; the others would lose their sign-in.
SELECT 'shared_mailbox', 'user ' || u.id, u.id, 'same mailbox as another account'
FROM (SELECT id, count(*) OVER (PARTITION BY remnashop_fork_archive.mailbox(email)) AS n
      FROM users WHERE email IS NOT NULL AND merged_into_user_id IS NULL
        AND NOT (telegram_id IS NOT NULL AND NOT is_email_verified)) u WHERE n > 1
UNION ALL
SELECT 'unusable_email', 'user ' || id, id, 'the panel refuses this address: a paid subscription could not be opened'
FROM users WHERE email IS NOT NULL AND merged_into_user_id IS NULL
  AND NOT (telegram_id IS NOT NULL AND NOT is_email_verified) AND NOT remnashop_fork_archive.usable(email)
UNION ALL
SELECT 'gift_without_plan', 'promocode ' || p.id, p.gift_buyer_id, 'the gifted plan no longer exists'
FROM promocodes p WHERE p.gift_payment_id IS NOT NULL AND p.is_active AND coalesce(p.expires_at > now(), true)
  AND NOT EXISTS (SELECT FROM promocode_activations a WHERE a.promocode_id = p.id)
  AND NOT EXISTS (SELECT FROM plans WHERE plans.id = (p.plan_snapshot ->> 'id')::integer)
UNION ALL
SELECT 'long_referral_code', 'user ' || id, id, 'longer than 16: a new code will be issued'
FROM users WHERE length(referral_code) > 16 AND merged_into_user_id IS NULL
UNION ALL
-- They could not sign in to the old shop either; the subscription itself keeps working.
SELECT 'no_sign_in', 'user ' || u.id, u.id, 'has a live subscription but neither Telegram nor an e-mail'
FROM users u JOIN subscriptions s ON s.id = u.current_subscription_id AND s.status IN ('ACTIVE', 'LIMITED', 'DISABLED')
WHERE u.telegram_id IS NULL AND u.email IS NULL AND u.merged_into_user_id IS NULL;

DO $$
DECLARE
  summary text;
  r record;
  -- The move loses nothing here: worth knowing, not worth stopping for.
  noted CONSTANT text[] := ARRAY['old_payment', 'waiting_reward', 'no_sign_in'];
  accepted CONSTANT text[] := string_to_array(replace(coalesce(current_setting('bridge.accept', true), ''), ' ', ''), ',');
BEGIN
  FOR r IN SELECT code, count(*) AS n, left(string_agg(ref, ', ' ORDER BY ref), 300) AS refs
           FROM remnashop_fork_archive.findings WHERE code = ANY (noted) GROUP BY code ORDER BY code LOOP
    RAISE NOTICE 'note %: % (%)', r.code, r.n, r.refs;
  END LOOP;
  SELECT string_agg(line, E'\n' ORDER BY line) INTO summary FROM (
    SELECT format('  %s: %s (%s)', code, count(*), left(string_agg(ref, ', ' ORDER BY ref), 300)) AS line
    FROM remnashop_fork_archive.findings
    WHERE NOT code = ANY (noted) AND NOT code = ANY (accepted) AND NOT code || ':' || split_part(ref, ' ', 2) = ANY (accepted)
    GROUP BY code) f;
  IF summary IS NOT NULL THEN
    RAISE EXCEPTION E'BRIDGE_BLOCKED\n%', summary
      USING HINT = 'Settle these in the old shop and take a new copy, or name the reviewed codes in bridge.accept.';
  END IF;
END $$;

-- 3. Remove the fork's own objects.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tgname, tgrelid::regclass AS t FROM pg_trigger
           WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace) LOOP
    EXECUTE format('DROP TRIGGER %I ON %s', r.tgname, r.t);
  END LOOP;
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN (
    'ad_links', 'alembic_version', 'broadcast_messages', 'broadcasts', 'payment_gateways', 'plan_durations',
    'plan_prices', 'plans', 'promocode_activations', 'promocodes', 'referral_rewards', 'referrals', 'settings',
    'subscriptions', 'transactions', 'user_oauth_providers', 'users') LOOP
    EXECUTE format('DROP TABLE public.%I CASCADE', r.tablename);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS f FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
           AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') LOOP
    EXECUTE format('DROP FUNCTION %s', r.f);
  END LOOP;
END $$;

-- 4. Say in stock terms what the fork's columns said.
-- A gift is somebody else's subscription. Under its real plan id its price would
-- become the credit of the buyer's own subscription.
UPDATE transactions SET purchase_type = 'NEW',
  plan_snapshot = plan_snapshot || jsonb_build_object('id', -1, 'name', (plan_snapshot ->> 'name') || ' (подарок)')
WHERE purchase_type = 'GIFT';
-- Plans remembered before 15 November 2025 lack the traffic reset rule, and 1.2 stops on the first of them.
-- The subscription itself knows it; for an order the fork reads the absence as NO_RESET.
UPDATE subscriptions SET plan_snapshot = plan_snapshot || jsonb_build_object('traffic_limit_strategy', traffic_limit_strategy)
WHERE NOT plan_snapshot ? 'traffic_limit_strategy';
UPDATE transactions SET plan_snapshot = plan_snapshot || '{"traffic_limit_strategy": "NO_RESET"}'
WHERE NOT plan_snapshot ? 'traffic_limit_strategy';
-- No provider page lives this long; left open it would count as an unpaid order.
UPDATE transactions SET status = 'CANCELED' WHERE status = 'PENDING' AND created_at <= now() - interval '24 hours';
-- 1.2 signs in whoever owns the mailbox. An address its owner never confirmed must
-- not open a Telegram customer's account.
UPDATE users SET email = NULL WHERE email IS NOT NULL AND NOT is_email_verified AND telegram_id IS NOT NULL;
UPDATE users SET is_blocked = true, email = NULL, telegram_id = NULL WHERE merged_into_user_id IS NOT NULL;

-- 5. Back to the stock 0046 structure.
ALTER TABLE broadcasts DROP COLUMN audience_count;
ALTER TABLE payment_gateways DROP COLUMN web_only;
ALTER TABLE promocodes DROP COLUMN gift_anonymous, DROP COLUMN gift_buyer_id, DROP COLUMN gift_payment_id;
ALTER TABLE referral_rewards
  DROP COLUMN accrual_strategy, DROP COLUMN accrual_strategy_snapshot, DROP COLUMN attempt_count,
  DROP COLUMN baseline_expire_at, DROP COLUMN config_value, DROP COLUMN issued_at, DROP COLUMN last_error,
  DROP COLUMN level, DROP COLUMN manual_alerted_at, DROP COLUMN manual_cause, DROP COLUMN manual_incident_version,
  DROP COLUMN next_attempt_at, DROP COLUMN operator_recovery_manifest_sha256, DROP COLUMN origin_referral_id,
  DROP COLUMN processing_lease_expires_at, DROP COLUMN processing_token_hash, DROP COLUMN refund_detected_at,
  DROP COLUMN reward_strategy, DROP COLUMN source_transaction_id, DROP COLUMN state, DROP COLUMN target_expire_at,
  DROP COLUMN target_subscription_id,
  DROP CONSTRAINT referral_rewards_referral_id_fkey,
  ADD CONSTRAINT referral_rewards_referral_id_fkey FOREIGN KEY (referral_id) REFERENCES referrals (id) ON DELETE CASCADE;
ALTER TABLE transactions
  DROP COLUMN cancellation_reason, DROP COLUMN fulfillment_alert_attempt_count,
  DROP COLUMN fulfillment_alert_lease_expires_at, DROP COLUMN fulfillment_alert_next_attempt_at,
  DROP COLUMN fulfillment_alert_token_hash, DROP COLUMN fulfillment_alerted_at, DROP COLUMN fulfillment_completed_at,
  DROP COLUMN fulfillment_last_error, DROP COLUMN fulfillment_lease_expires_at, DROP COLUMN fulfillment_started_at,
  DROP COLUMN fulfillment_status, DROP COLUMN fulfillment_token_hash, DROP COLUMN gift_anonymous,
  DROP CONSTRAINT uq_transactions_id_user_id;
DROP INDEX ix_transactions_user_created_id;
ALTER TABLE users
  DROP COLUMN email_news_enabled, DROP COLUMN email_news_enabled_at, DROP COLUMN email_service_notifications_enabled,
  DROP COLUMN merged_at, DROP COLUMN merged_into_user_id, DROP COLUMN subscription_expiration_email_enabled,
  DROP COLUMN subscription_expiration_email_enabled_at, ALTER COLUMN password_reset_attempts DROP DEFAULT;
ALTER TYPE purchase_type RENAME TO fork_purchase_type;
CREATE TYPE purchase_type AS ENUM ('NEW', 'RENEW', 'CHANGE');
ALTER TABLE transactions ALTER COLUMN purchase_type TYPE purchase_type USING purchase_type::text::purchase_type;
-- The archive still uses the fork's types: they move there instead of disappearing.
ALTER TYPE fork_purchase_type SET SCHEMA remnashop_fork_archive;
ALTER TYPE referral_accrual_strategy SET SCHEMA remnashop_fork_archive;
ALTER TYPE referral_reward_state SET SCHEMA remnashop_fork_archive;
ALTER TYPE referral_reward_strategy SET SCHEMA remnashop_fork_archive;
ALTER TYPE transaction_fulfillment_status SET SCHEMA remnashop_fork_archive;
UPDATE alembic_version SET version_num = '0046';

-- 6. Prove the structure is stock 0046 before anything is kept.
DO $$
DECLARE shape text;
BEGIN
  SELECT md5(string_agg(line, E'\n' ORDER BY line COLLATE "C")) INTO shape FROM (
    SELECT concat_ws(' ', table_name, column_name, udt_name, character_maximum_length, is_nullable) AS line
    FROM information_schema.columns WHERE table_schema = 'public'
    UNION ALL
    SELECT t.typname || ' ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
    FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typnamespace = 'public'::regnamespace GROUP BY t.typname) s;
  IF shape IS DISTINCT FROM '18d94c6c1ff44d1f883dc8eaf029c13b' THEN
    RAISE EXCEPTION 'the result is not the stock 0046 structure (%): this database differs from fork 0064', shape;
  END IF;
END $$;
COMMIT;
