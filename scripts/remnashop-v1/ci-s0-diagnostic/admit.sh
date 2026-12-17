#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
die() { printf '%s\n' "$*" >&2; exit 78; }
branch=refs/heads/migration/remnashop-v1.1-remnawave-3.4
base=608112264f24b5f2b7bfe66ed79358503ff22709
marker=.github/cleanpay-s0-diagnostic.activate
[[ "${GITHUB_REPOSITORY:-}" == flake92/clean-pay && "${GITHUB_EVENT_NAME:-}" == push && "${GITHUB_REF:-}" == "$branch" ]] || die 'Wrong event, repository or ref'
[[ "${S0_EVENT_FORCED:-}" == false && "${S0_EVENT_CREATED:-}" == false && "${S0_EVENT_DELETED:-}" == false ]] || die 'Not an ordinary branch update'
[[ "${S0_EVENT_BEFORE:-}" == "$base" ]] || die 'Unexpected base'
[[ "${S0_PIN:-}:${S0_HEAD:-}" == fd26e04dad7fc3326e1c1527e8a07001a7a4e4bd:1058 ||
   "${S0_PIN:-}:${S0_HEAD:-}" == 08521ce2848f52ec94e726cb965edeca0242bc46:1069 ]] || die 'Unexpected stock source/revision pair'
head=$(git rev-parse --verify HEAD)
[[ "$head" == "${GITHUB_SHA:-}" && "$head" == "${S0_EVENT_AFTER:-}" ]] || die 'Unexpected checked-out commit'
code=$(git rev-parse --verify HEAD^)
[[ "$(git rev-list --parents -n1 "$head")" == "$head $code" ]] || die 'Marker commit parents differ'
[[ "$(git rev-list --parents -n1 "$code")" == "$code $base" ]] || die 'Code commit parents differ'
[[ "$(git diff --name-status --no-renames "$code" "$head")" == "$(printf 'A\t%s' "$marker")" ]] || die 'Final commit must only add marker'
[[ "$(git ls-tree "$head" -- "$marker" | cut -d" " -f1-2)" == "100644 blob" ]] || die 'Invalid marker file type'
printf 'S0-only\nbase=%s\ncode=%s\n' "$base" "$code" | cmp - <(git show "$head:$marker") || die 'Marker content differs'
code_paths=$(git diff --name-status --no-renames "$base" "$code")
expected_paths=$(printf 'A\t%s\n' \
  .github/workflows/cleanpay-s0-diagnostic.yml \
  scripts/remnashop-v1/ci-s0-diagnostic/admit.sh \
  scripts/remnashop-v1/ci-s0-diagnostic/prepare.sh \
  scripts/remnashop-v1/ci-s0-diagnostic/schema.sh)
[[ "$code_paths" == "$expected_paths" ]] || die 'Diagnostic commit differs from exact file list'
while IFS=$'\t' read -r op path; do
  [[ "$op" == A ]] || die 'Diagnostic commit must only add files'
  case "$path" in
    .github/workflows/cleanpay-s0-diagnostic.yml|scripts/remnashop-v1/ci-s0-diagnostic/*) ;;
    *) die 'Unexpected file in diagnostic commit' ;;
  esac
  [[ "$(git ls-tree "$code" -- "$path" | cut -d" " -f1-2)" == "100644 blob" ]] || die 'Diagnostic commit contains nonregular file'
done <<< "$code_paths"
printf 'S0 admission PASS base=%s code=%s marker=%s source=%s revision=%s\n' "$base" "$code" "$head" "$S0_PIN" "$S0_HEAD"
