# Stock RemnaShop cabinet: one OTP session from sign-in to revocation

This check runs official upstream ASGI routes through httpx against disposable PostgreSQL and Valkey, not a CleanPay session or a live deployment. The email delivery is an in-process recording fixture; no real inbox receives mail. The receipts and credentials stay local to the test. The browser, production switches, payments, and the panel are out of scope.

The pinned GitHub Action verifies the same mailbox and identity from the OTP result through profile and own subscriptions, checks a peer is not disclosed, confirms repeated use of the OTP is rejected, and records the result of reading with the revoked access token. No trading or purchase route is called.

Before execution inspect the GitHub Actions matrix, exact upstream fixture and Alembic hash. Command: `bash scripts/remnashop-v1/ci-native-read/run.sh`. Inputs, pytest stdout/stderr, exit codes, revision and cleanup are saved as the matrix artifacts. If this fails, inspect the exact upstream behavior before changing any CleanPay adapter. A green check still leaves the separate CleanPay runtime integration open.
