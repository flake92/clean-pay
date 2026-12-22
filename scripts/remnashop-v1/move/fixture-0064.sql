-- Synthetic fork 0064 data: one row for every case the move has to get right.
INSERT INTO plans (id, order_index, public_code, name, description, type, availability, is_active, is_trial, traffic_limit, device_limit, traffic_limit_strategy, internal_squads) VALUES
  (1, 1, 'pro', 'Про', NULL, 'BOTH', 'ALL', true, false, 100, 3, 'MONTH', '{}'),
  (2, 2, 'max', 'Макс', NULL, 'UNLIMITED', 'ALL', true, false, 0, 0, 'NO_RESET', '{}');
INSERT INTO plan_durations (id, plan_id, days, order_index) VALUES (1, 1, 30, 1), (2, 1, 365, 2), (3, 2, 30, 1);
INSERT INTO plan_prices (id, plan_duration_id, currency, price) VALUES (1, 1, 'RUB', 300), (2, 2, 'RUB', 3000), (3, 3, 'RUB', 500), (4, 1, 'XTR', 200);
INSERT INTO settings (default_currency, access, requirements, notifications, referral, menu, backup, blacklist)
VALUES ('RUB', '{"mode":"PUBLIC","payments_allowed":true,"registration_allowed":true}', '{"rules_required":false,"channel_required":false,"rules_link":"https://t.me/rules","channel_link":"https://t.me/channel","channel_id":null}',
  '{}', '{"enable":true,"level":1,"accrual_strategy":"ON_FIRST_PAYMENT","reward":{"type":"EXTRA_DAYS","strategy":"AMOUNT","config":{"1":5}}}', '{}', '{}', '{}');
INSERT INTO payment_gateways (id, order_index, type, currency, is_active, settings, web_only) VALUES
  (1, 1, 'TELEGRAM_STARS', 'XTR', true, '{}', false),
  (2, 2, 'YOOKASSA', 'RUB', true, '{"shop_id":"100","api_key":"test_key","customer":"shop@example.test","vat_code":1}', false),
  (3, 3, 'CRYPTOPAY', 'USD', true, '{"api_key":"1:test"}', true);

INSERT INTO users (id, telegram_id, username, email, is_email_verified, name, auth_type, password_hash, role, language, referral_code, points, personal_discount, purchase_discount, is_blocked, is_bot_blocked, is_rules_accepted, is_trial_available, token_version) VALUES
  (1, 1000, 'owner', NULL, false, 'Владелец', 'TELEGRAM', NULL, 'OWNER', 'RU', 'own001', 0, 0, 0, false, false, true, false, 0),
  (2, 2000, 'anna', 'anna@example.com', true, 'Анна', 'TELEGRAM', NULL, 'USER', 'RU', 'ann002', 15, 10, 0, false, false, true, false, 0),
  (3, NULL, NULL, 'boris@example.com', true, 'Борис', 'EMAIL', 'pbkdf2$x', 'USER', 'RU', 'bor003', 0, 0, 5, false, false, true, false, 0),
  (4, 4000, 'vera', 'not-hers@example.com', false, 'Вера', 'TELEGRAM', NULL, 'USER', 'EN', 'ver004', 0, 0, 0, false, false, true, true, 0),
  (5, NULL, NULL, 'gleb@example.com', false, 'Глеб', 'EMAIL', 'pbkdf2$y', 'USER', 'RU', 'gle005', 0, 0, 0, false, false, true, true, 0),
  (6, NULL, NULL, NULL, false, 'Объединён', 'EMAIL', NULL, 'USER', 'RU', 'old006', 0, 0, 0, true, false, true, false, 1);
UPDATE users SET merged_into_user_id = 2, merged_at = now() WHERE id = 6;
UPDATE users SET email_news_enabled = true, email_news_enabled_at = now() WHERE id = 5;

INSERT INTO subscriptions (id, user_id, user_remna_id, status, is_trial, traffic_limit, device_limit, traffic_limit_strategy, internal_squads, expire_at, url, plan_snapshot) VALUES
  (1, 2, '00000000-0000-4000-8000-0000000000a1', 'ACTIVE', false, 100, 3, 'MONTH', '{}', date_trunc('day', now()) + interval '20 days', 'https://sub.example.test/shortanna',
   '{"id":1,"name":"Про","type":"BOTH","duration":30,"traffic_limit":100,"device_limit":3,"traffic_limit_strategy":"MONTH","is_trial":false}'),
  (2, 3, '00000000-0000-4000-8000-0000000000a2', 'ACTIVE', false, 0, 0, 'NO_RESET', '{}', date_trunc('day', now()) + interval '9 days', 'https://sub.example.test/shortboris',
   '{"id":2,"name":"Макс","type":"UNLIMITED","duration":30,"traffic_limit":0,"device_limit":0,"traffic_limit_strategy":"NO_RESET","is_trial":false}');
UPDATE users SET current_subscription_id = 1 WHERE id = 2;
UPDATE users SET current_subscription_id = 2 WHERE id = 3;

INSERT INTO transactions (id, payment_id, user_id, status, purchase_type, gateway_type, currency, is_test, pricing, plan_snapshot, created_at, updated_at, fulfillment_status, fulfillment_started_at, fulfillment_completed_at, cancellation_reason, gift_anonymous) VALUES
  (1, '00000000-0000-4000-8000-000000000001', 2, 'COMPLETED', 'NEW', 'YOOKASSA', 'RUB', false, '{"original_amount":"300","discount_percent":0,"final_amount":"300"}',
   '{"id":1,"name":"Про","type":"BOTH","duration":30,"traffic_limit":100,"device_limit":3,"traffic_limit_strategy":"MONTH"}', now() - interval '10 days', now() - interval '10 days', 'SUCCEEDED', now(), now(), NULL, false),
  (2, '00000000-0000-4000-8000-000000000002', 3, 'COMPLETED', 'NEW', 'YOOKASSA', 'RUB', false, '{"original_amount":"500","discount_percent":0,"final_amount":"500"}',
   '{"id":2,"name":"Макс","type":"UNLIMITED","duration":30,"traffic_limit":0,"device_limit":0,"traffic_limit_strategy":"NO_RESET"}', now() - interval '21 days', now() - interval '21 days', 'SUCCEEDED', now(), now(), NULL, false),
  (3, '00000000-0000-4000-8000-000000000003', 2, 'COMPLETED', 'GIFT', 'YOOKASSA', 'RUB', false, '{"original_amount":"3000","discount_percent":0,"final_amount":"3000"}',
   '{"id":1,"name":"Про","type":"BOTH","duration":365,"traffic_limit":100,"device_limit":3,"traffic_limit_strategy":"MONTH"}', now() - interval '2 days', now() - interval '2 days', 'SUCCEEDED', now(), now(), NULL, true),
  (4, '00000000-0000-4000-8000-000000000004', 5, 'PENDING', 'NEW', 'YOOKASSA', 'RUB', false, '{"original_amount":"300","discount_percent":0,"final_amount":"300"}',
   '{"id":1,"name":"Про","type":"BOTH","duration":30,"traffic_limit":100,"device_limit":3,"traffic_limit_strategy":"MONTH"}', now() - interval '5 days', now() - interval '5 days', 'NOT_STARTED', NULL, NULL, NULL, false),
  (5, '00000000-0000-4000-8000-000000000005', 3, 'CANCELED', 'RENEW', 'YOOKASSA', 'RUB', false, '{"original_amount":"500","discount_percent":0,"final_amount":"500"}',
   '{"id":2,"name":"Макс","type":"UNLIMITED","duration":30,"traffic_limit":0,"device_limit":0,"traffic_limit_strategy":"NO_RESET"}', now() - interval '4 days', now() - interval '4 days', 'NOT_STARTED', NULL, NULL, 'PROVIDER', false);

INSERT INTO promocodes (id, code, is_active, reward_type, reward, plan_snapshot, availability, expires_at, max_activations, is_reusable, gift_payment_id, gift_buyer_id, gift_anonymous) VALUES
  (1, 'GIFT-AAAA-BBBB-CCCC', true, 'SUBSCRIPTION', NULL, '{"id":1,"name":"Про","duration":365,"traffic_limit":100,"device_limit":3,"traffic_limit_strategy":"MONTH"}', 'ALL', now() + interval '300 days', 1, false, '00000000-0000-4000-8000-000000000003', 2, true),
  (2, 'SPRING', true, 'PURCHASE_DISCOUNT', 5, NULL, 'ALL', NULL, NULL, false, NULL, NULL, false);
INSERT INTO promocode_activations (id, promocode_id, user_id) VALUES (1, 2, 3);
INSERT INTO referrals (id, level, referrer_id, referred_id) VALUES (1, 'FIRST', 2, 3);
INSERT INTO referral_rewards (id, referral_id, user_id, type, amount, is_issued, state, issued_at) VALUES (1, 1, 2, 'EXTRA_DAYS', 5, true, 'ISSUED', now());

-- One device to carry, one behind a push service RemnaShop 1.2 does not talk to.
INSERT INTO web_push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent) VALUES
  (1, 3, 'https://fcm.googleapis.com/fcm/send/boris', 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', 'tBHItJI5svbpez7KI4CCXg', 'Chrome'),
  (2, 3, 'https://push.example.test/boris', 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', 'tBHItJI5svbpez7KI4CCXg', 'Other');

-- The rows above name their ids; the old shop must go on after them.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT table_name AS t, column_name AS c FROM information_schema.columns
           WHERE table_schema = 'public' AND column_default LIKE 'nextval(%' LOOP
    EXECUTE format('SELECT setval(pg_get_serial_sequence(%L, %L), coalesce(max(%I), 0) + 1, false) FROM public.%I', 'public.' || r.t, r.c, r.c, r.t);
  END LOOP;
END $$;
