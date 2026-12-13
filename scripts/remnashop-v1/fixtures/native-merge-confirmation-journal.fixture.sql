CREATE TABLE "NativeMergeConfirmation" (
  "attemptHash" text PRIMARY KEY,
  "pairHash" text NOT NULL UNIQUE,
  "status" text NOT NULL DEFAULT 'CLAIMED',
  "claimedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" timestamptz,
  CONSTRAINT "NativeMergeConfirmation_attempt_hash_check" CHECK ("attemptHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "NativeMergeConfirmation_pair_hash_check" CHECK ("pairHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "NativeMergeConfirmation_resolution_check" CHECK (
    ("status" = 'CLAIMED' AND "resolvedAt" IS NULL) OR
    ("status" IN ('ACKNOWLEDGED', 'UNCERTAIN', 'RECONCILED') AND "resolvedAt" IS NOT NULL AND "resolvedAt" >= "claimedAt")
  )
);
