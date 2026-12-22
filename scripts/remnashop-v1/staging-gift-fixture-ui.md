# Local gift rehearsal screen

/gift/staging is a separate, local-only screen. It is absent unless the native OTP flags and the three gift fixture routes are enabled. It is always absent in production. It requires a verified current native session; the configured fixture buyer sees the prepared quote and the manual reveal button. A recipient can enter a synthetic code and retry the same operation if its result is uncertain.

Use the dedicated fixture roles, SQL and synthetic keys documented in staging-gift-fixture-checkout.md, staging-gift-fixture-reveal.md and staging-gift-fixture-redeem.md. Set CLEAN_PAY_V1_GIFT_FIXTURE_UI=true, CLEAN_PAY_V1_GIFT_FIXTURE_UI_BUYER_ID to the synthetic native buyer ID, CLEAN_PAY_V1_GIFT_FIXTURE_UI_OPERATION_ID to the UUID of its pre-provisioned fixture checkout and CLEAN_PAY_V1_GIFT_FIXTURE_UI_QUOTE_HASH to the matching lowercase SHA-256 quote digest. Do not configure production or real accounts. The quote remains checked by the checkout endpoint; the page does not create an offer, record payment, or operate the panel.

The test operator must independently install the synthetic signed settlement and link the funded synthetic grant before the recipient can redeem. The page never handles real payments, calls Remnawave, stores gift codes in browser storage, or replaces /gift. It is not a production migration feature.
