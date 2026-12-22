# Standalone CleanPay cabinet against pinned RemnaShop

The dedicated matrix starts stock RemnaShop routes behind TLS bound to an isolated runner bridge and the exact CleanPay production-mode application image. The test only uses ephemeral databases, a recording mail fixture, and an ephemeral trust certificate. Real accounts, payment gateways, panel data and system trust are not changed.

The job pins upstream SHA and schema, runs the normal CleanPay production image startup, and uses the separately guarded read-only CI cabinet mode. It calls the actual CleanPay HTTP routes using the one synthetic OTP, checks the resulting cookie and the cabinet response, reads one own subscription and connection link, blocks another owner and a catalog route, then confirms logout removes access. It does not automate a challenge.

Command: `bash scripts/remnashop-v1/ci-release-cabinet/run.sh`. Record per-version stdout, stderr, status, SHA, image references, and cleanup. The report must separate passes from stand setup or runtime failures. Do not copy fixture origin values into a live deployment.
