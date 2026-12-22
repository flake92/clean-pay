-- After RemnaShop 1.2 migrated the bridged copy (schemas public, legacy and
-- remnashop_fork_archive all present), before its services start.
-- Restores the choices 0046 could not carry, then compares the result with the
-- fork's own data. Any lost customer, subscription, payment or gift aborts it.
BEGIN;
SET LOCAL search_path = public, pg_catalog;
DO $$
BEGIN
  IF to_regnamespace('remnashop_fork_archive') IS NULL OR to_regnamespace('legacy') IS NULL
     OR to_regclass('public.subscriptions') IS NULL THEN
    RAISE EXCEPTION 'expected a bridged copy already migrated by RemnaShop 1.2';
  END IF;
END $$;

-- News by e-mail was opt-in in the fork and is opt-out in 1.2. A customer who can
-- only be reached by e-mail and never agreed must not start receiving it.
UPDATE users SET marketing_opt_out = true FROM remnashop_fork_archive.users old
WHERE old.id = users.id AND users.telegram_id IS NULL AND NOT old.email_news_enabled;

-- 1.2 starts with every cabinet sign-in switched off and unknown mail domains refused.
-- CleanPay customers come in by e-mail or Telegram, from any mailbox, as before.
-- The mail server and the bot token are entered in the dashboard: they were never in the database.
INSERT INTO cabinet_auth_settings (id, email_enabled, telegram_enabled, telegram_deeplink_enabled, restrict_email_domains)
SELECT 1, true, true, true, false WHERE NOT EXISTS (SELECT FROM cabinet_auth_settings);

-- 1.2 leaves only Stars in the bot. Whatever the fork offered there stays on offer.
UPDATE payment_gateways n SET telegram_enabled = true FROM remnashop_fork_archive.payment_gateways o
WHERE o.id = n.id AND o.is_active AND NOT o.web_only AND NOT n.telegram_enabled;

-- The fork put one address of the shop's on every YooKassa receipt. 1.2 keeps it in the shop
-- settings, and without it the bot asks each customer for an e-mail before paying.
-- A missing row reads as 3 subscriptions, a row without the number as unlimited.
INSERT INTO shop_settings (id, max_active_subscriptions, payment_email)
SELECT 1, 3, btrim(o.settings->>'customer') FROM remnashop_fork_archive.payment_gateways o
WHERE o.type::text = 'YOOKASSA' AND o.is_active AND length(o.settings->>'customer') <= 320
  AND btrim(o.settings->>'customer') ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
ON CONFLICT (id) DO UPDATE SET payment_email = coalesce(shop_settings.payment_email, excluded.payment_email);

-- Days earned but still waiting for a paid plan: 1.2 skips such rewards, though its bonus balance
-- works the same way, the customer adds the days to a plan once there is one.
WITH moved AS (
  INSERT INTO referral_rewards (id, referral_id, referrer_id, payment_key, type, amount, created_at, updated_at)
  SELECT o.id, o.referral_id, o.user_id, 'legacy:' || o.id, 'EXTRA_DAYS', o.amount, o.created_at, o.updated_at
  FROM remnashop_fork_archive.waiting_days o JOIN users u ON u.id = o.user_id JOIN referrals r ON r.id = o.referral_id
  WHERE NOT EXISTS (SELECT FROM referral_rewards n WHERE n.id = o.id)
  RETURNING referrer_id, amount
)
UPDATE users SET bonus_days = bonus_days + m.days
FROM (SELECT referrer_id, sum(amount)::integer AS days FROM moved GROUP BY referrer_id) m WHERE users.id = m.referrer_id;
SELECT setval(pg_get_serial_sequence('referral_rewards', 'id'), coalesce(max(id), 0) + 1, false) FROM referral_rewards;

DROP TABLE IF EXISTS remnashop_fork_archive.verification;
CREATE TABLE remnashop_fork_archive.verification (severity text NOT NULL, code text NOT NULL, ref text NOT NULL);
INSERT INTO remnashop_fork_archive.verification
SELECT 'error', 'customer_changed', 'user ' || o.id
FROM remnashop_fork_archive.users o LEFT JOIN users n ON n.id = o.id
WHERE o.merged_into_user_id IS NULL AND (n.id IS NULL OR n.telegram_id IS DISTINCT FROM o.telegram_id
  OR n.points IS DISTINCT FROM o.points OR n.personal_discount <> o.personal_discount
  OR n.purchase_discount <> o.purchase_discount OR n.is_blocked <> o.is_blocked
  OR n.is_trial_available <> o.is_trial_available)
UNION ALL
SELECT CASE WHEN 'shared_mailbox' IN (SELECT code FROM remnashop_fork_archive.findings f WHERE f.user_id = o.id)
  THEN 'warning' ELSE 'error' END, 'email_lost', 'user ' || o.id
FROM remnashop_fork_archive.users o JOIN users n ON n.id = o.id
WHERE o.merged_into_user_id IS NULL AND o.email IS NOT NULL AND (o.is_email_verified OR o.telegram_id IS NULL)
  AND n.email IS DISTINCT FROM lower(btrim(o.email))
UNION ALL
-- 1.2 finds the panel user by link, name or Telegram; without one it skips the row.
SELECT 'error', 'live_subscription_lost', 'subscription ' || o.id || ' of user ' || o.user_id
FROM remnashop_fork_archive.subscriptions o
JOIN remnashop_fork_archive.users u ON u.current_subscription_id = o.id
LEFT JOIN subscriptions n ON n.id = o.id AND n.user_id = o.user_id AND n.status <> 'DELETED'
WHERE o.status <> 'DELETED' AND n.id IS NULL
UNION ALL
SELECT 'warning', 'expiry_changed', format('subscription %s: %s -> %s', o.id, o.expire_at, n.expire_at)
FROM remnashop_fork_archive.subscriptions o
JOIN remnashop_fork_archive.users u ON u.current_subscription_id = o.id
JOIN subscriptions n ON n.id = o.id
WHERE o.status <> 'DELETED' AND abs(extract(epoch FROM n.expire_at - o.expire_at)) > 60
UNION ALL
SELECT 'error', 'payment_changed', 'transaction ' || o.id
FROM remnashop_fork_archive.transactions o LEFT JOIN transactions n ON n.id = o.id
WHERE n.id IS NULL OR n.user_id <> o.user_id OR n.idempotency_key <> o.payment_id::text
  OR n.final_price <> (o.pricing ->> 'final_amount')::numeric OR n.currency::text <> o.currency::text
  OR n.status::text <> CASE WHEN o.status = 'COMPLETED' THEN 'PAID'
       WHEN o.status = 'PENDING' AND NOT EXISTS (SELECT FROM remnashop_fork_archive.findings f
         WHERE f.code = 'open_order' AND f.ref = 'transaction ' || o.id) THEN 'CANCELED' ELSE o.status::text END
UNION ALL
SELECT 'error', 'gift_code_lost', 'promocode ' || o.id
FROM remnashop_fork_archive.promocodes o LEFT JOIN promocodes n ON n.id = o.id AND n.code = o.code
WHERE o.gift_payment_id IS NOT NULL AND o.is_active AND coalesce(o.expires_at > now(), true)
  AND NOT EXISTS (SELECT FROM remnashop_fork_archive.promocode_activations a WHERE a.promocode_id = o.id)
  AND NOT EXISTS (SELECT FROM remnashop_fork_archive.findings f WHERE f.code = 'gift_without_plan' AND f.ref = 'promocode ' || o.id)
  AND (n.id IS NULL OR NOT n.is_active OR n.reward_plan_id IS NULL
    OR n.reward_duration_days IS DISTINCT FROM (o.plan_snapshot ->> 'duration')::integer)
UNION ALL
SELECT 'error', 'promocode_use_lost', 'activation ' || o.id
FROM remnashop_fork_archive.promocode_activations o LEFT JOIN promocode_activations n ON n.id = o.id AND n.user_id = o.user_id
WHERE n.id IS NULL
UNION ALL
SELECT 'error', 'referral_lost', 'referral ' || o.id
FROM remnashop_fork_archive.referrals o
LEFT JOIN referrals n ON n.id = o.id AND n.referrer_id = o.referrer_id AND n.referred_id = o.referred_id
WHERE n.id IS NULL
UNION ALL
SELECT 'error', 'waiting_days_lost', format('user %s: %s days instead of %s', o.user_id, coalesce(n.bonus_days, 0), o.days)
FROM (SELECT user_id, sum(amount) AS days FROM remnashop_fork_archive.waiting_days GROUP BY user_id) o
LEFT JOIN users n ON n.id = o.user_id WHERE coalesce(n.bonus_days, 0) <> o.days
UNION ALL
-- A period without a price in the shop's main currency becomes free there.
SELECT 'error', 'price_became_zero', format('plan %s, %s days', d.plan_id, d.days)
FROM plan_durations d JOIN plans p ON p.id = d.plan_id
WHERE d.base_price = 0 AND p.is_active AND NOT p.is_trial
  AND EXISTS (SELECT FROM remnashop_fork_archive.plan_prices o WHERE o.plan_duration_id = d.id AND o.price > 0)
UNION ALL
SELECT 'error', 'price_changed', format('plan %s, %s days, %s: %s -> %s', d.plan_id, d.days, o.currency, o.price,
  coalesce(v.price, d.base_price))
FROM remnashop_fork_archive.plan_prices o JOIN plan_durations d ON d.id = o.plan_duration_id JOIN plans p ON p.id = d.plan_id
CROSS JOIN pricing_settings s LEFT JOIN plan_price_overrides v ON v.plan_duration_id = d.id AND v.currency::text = o.currency::text
WHERE p.is_active AND (v.id IS NOT NULL OR s.anchor_currency::text = o.currency::text) AND coalesce(v.price, d.base_price) <> o.price
UNION ALL
SELECT 'warning', 'gateway_disabled', o.type::text
FROM remnashop_fork_archive.payment_gateways o LEFT JOIN payment_gateways n ON n.id = o.id
WHERE o.is_active AND NOT coalesce(n.is_active, false)
UNION ALL
-- Nothing the fork offered in the bot may drop out of it.
SELECT 'error', 'gateway_left_bot', o.type::text
FROM remnashop_fork_archive.payment_gateways o JOIN payment_gateways n ON n.id = o.id
WHERE o.is_active AND NOT o.web_only AND NOT n.telegram_enabled;

DO $$
DECLARE r record; failed text;
BEGIN
  FOR r IN SELECT severity, code, count(*) AS n, left(string_agg(ref, ', ' ORDER BY ref), 300) AS refs
           FROM remnashop_fork_archive.verification GROUP BY severity, code ORDER BY severity, code LOOP
    RAISE NOTICE '% %: % (%)', r.severity, r.code, r.n, r.refs;
    IF r.severity = 'error' THEN failed := concat_ws(', ', failed, r.code || ' x' || r.n || ' (' || r.refs || ')'); END IF;
  END LOOP;
  IF failed IS NOT NULL THEN RAISE EXCEPTION 'MOVE_INCOMPLETE: %', failed; END IF;
END $$;
COMMIT;
