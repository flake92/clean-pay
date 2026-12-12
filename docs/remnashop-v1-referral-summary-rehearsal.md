# Native referral summary rehearsal

POST /auth/v1/session/referrals is an opt-in, nonproduction-only read adapter. It requires the native cabinet session and CleanPay's trusted request source. It accepts no request payload or user selector. It calls the pinned RemnaShop 1.1.1 GET /api/v1/referrals/me with the stored upstream session, checks the session again, and returns a private noncached projection.

Set CLEAN_PAY_V1_REFERRAL_SUMMARY=true only on a local synthetic rehearsal with native OTP/session flags and a scoped RemnaShop origin already configured. This read path does not change legacy /referral. It excludes upstream referrer and buyer identities. Monetary-like points amounts remain strings. The read projection permits hyphens in migrated codes without changing public invite URL rules.

This does not attach referrals to registrations, reset codes, redeem bonus days, issue rewards, or authorize a deployment. Those operations and the public user-facing migration need separate parity and rollback checks.
