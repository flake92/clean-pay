# Fixture-only buyer reveal

POST /auth/v1/session/gifts/staging-reveal takes only operationId and is closed in production. It rechecks native OTP identity and the current session, then unwraps only the buyer's sealed, unexpired, settled fixture gift with AES-GCM and a separately keyed lookup digest. Response is private and not cacheable. No charge, grant effect or panel access.

For a dedicated local rehearsal only, provision the checkout journal, fixture offer, fixture settlement and envelope-reader SQL in cleanpay_gift_checkout_staging. Set CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL=true and CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL_DB_URL to a password-protected PostgreSQL URL on 127.0.0.1 with the exact database cleanpay_gift_checkout_staging and login cleanpay_gift_fixture_reader. Give this reader only CONNECT, schema USAGE, and EXECUTE on read_own_fixture_envelope(text,integer,uuid). Keep it separate from checkout and settlement roles.

Set independent fixture-only 32-byte keys in canonical base64url form through CLEAN_PAY_V1_GIFT_FIXTURE_ENCRYPT_KEY and CLEAN_PAY_V1_GIFT_FIXTURE_LOOKUP_KEY. Never reuse live keys, record keys or gift codes in logs, or expose this route on the working environment. The independently verified local settlement fixture must use the same envelope format. The reveal route does not implement a provider webhook or consume the gift.
