# Native referral attribution rehearsal

The existing /invite/{code} route creates the signed first-attribution cookie. With both the ordinary native OTP flag and CLEAN_PAY_V1_REFERRAL_ATTRIBUTION=true, the staging request-code handler checks that the signed cookie is valid, unique and unexpired, then passes that verified referral code as ref in the single native OTP request. The public browser body cannot supply ref. RemnaShop associates it with the original challenge; supplying a different cookie during verification cannot replace that stored attribution. The attribution flag is always off in production.

Exercise only on a fresh isolated fixture with a controlled local SMTP sink, synthetic actors and rewards disabled. The tested case registers exactly one new actor, attributes one edge to its inviter, rejects reuse of the OTP attempt and revokes the resulting session. It does not award points or bonus days, reparent current users, contact a real recipient, or modify subscriptions. This does not change legacy /invite URL validation for migrated nonstandard referral code formats.

A newly recorded user or referral edge must be included in any post-cutover rollback reconciliation. Restoring the pre-cutover snapshot alone would otherwise lose those records. Do not copy credential hashes, tokens or implied notification consent as part of a referral reconciliation.
