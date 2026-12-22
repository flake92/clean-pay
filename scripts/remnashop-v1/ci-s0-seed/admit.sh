#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
die() { printf '%s\n' "$*" >&2; exit 78; }

branch=refs/heads/migration/remnashop-v1.1-remnawave-3.4
base=94bbbf5e39722e28fbe979e66267de743df1bed4
marker=.github/cleanpay-s0-seed.once
manifest=(
  .github/workflows/cleanpay-s0-seed.yml
  scripts/remnashop-v1/ci-s0-seed/admit.sh
  scripts/remnashop-v1/ci-s0-seed/seed.py
  scripts/remnashop-v1/ci-s0-seed/seed.sh
)

[[ "${GITHUB_REPOSITORY:-}" == flake92/clean-pay &&
   "${GITHUB_EVENT_NAME:-}" == push &&
   "${GITHUB_RUN_ATTEMPT:-}" == 1 &&
   "${GITHUB_REF:-}" == "$branch" ]] || die 'Wrong event, repository, attempt or ref'
[[ "${S0_EVENT_FORCED:-}" == false && "${S0_EVENT_CREATED:-}" == false &&
   "${S0_EVENT_DELETED:-}" == false ]] || die 'Not an ordinary branch update'
[[ "${S0_EVENT_BEFORE:-}" == "$base" ]] || die 'Unexpected base'
[[ "${S0_PIN:-}:${S0_HEAD:-}" == fd26e04dad7fc3326e1c1527e8a07001a7a4e4bd:1058 ||
   "${S0_PIN:-}:${S0_HEAD:-}" == 08521ce2848f52ec94e726cb965edeca0242bc46:1069 ]] || die 'Unexpected stock source/revision pair'

head=$(git rev-parse --verify HEAD)
[[ "$head" == "${GITHUB_SHA:-}" && "$head" == "${S0_EVENT_AFTER:-}" ]] || die 'Unexpected checked-out commit'
code=$(git rev-parse --verify HEAD^)
[[ "$(git rev-list --parents -n1 "$head")" == "$head $code" ]] || die 'Marker commit parents differ'
[[ "$(git rev-list --parents -n1 "$code")" == "$code $base" ]] || die 'Code commit parents differ'
[[ "$(git diff --name-status --no-renames "$code" "$head")" == "$(printf 'A\t%s' "$marker")" ]] || die 'Final commit must only add seed marker'
[[ "$(git ls-tree "$head" -- "$marker" | cut -d" " -f1-2)" == '100644 blob' ]] || die 'Invalid marker file type'
printf 'S0-seed-only\nbase=%s\ncode=%s\n' "$base" "$code" | cmp - <(git show "$head:$marker") || die 'Marker content differs'

expected_paths=$(printf 'A\t%s\n' "${manifest[@]}")
[[ "$(git diff --name-status --no-renames "$base" "$code")" == "$expected_paths" ]] || die 'Seed commit differs from exact file list'
for path in "${manifest[@]}"; do
  [[ "$(git ls-tree "$code" -- "$path" | cut -d" " -f1-2)" == '100644 blob' ]] || die 'Seed commit contains nonregular file'
done
[[ "${S0_SEED_MODE:-}" == synthetic-fixture-v1 &&
   "${S0_SEED_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] || die 'Missing reviewed seed digest or mode'
seed_hash=$(git show "$code:scripts/remnashop-v1/ci-s0-seed/seed.py" | sha256sum)
[[ "${seed_hash%% *}" == "$S0_SEED_SHA256" ]] || die 'Seed digest differs'
printf 'S0 seed admission PASS base=%s code=%s marker=%s source=%s revision=%s\n' "$base" "$code" "$head" "$S0_PIN" "$S0_HEAD"
