#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$GITHUB_WORKSPACE"
evidence="$RUNNER_TEMP/lifecycle-evidence"
pg="cp-lifecycle-fixture-$GITHUB_RUN_ID"
mkdir -p "$evidence"
export NODE_ENV=test PGHOST=127.0.0.1 PGUSER=cp_fixture PGDATABASE=cp_lifecycle
PGPASSWORD="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
export PGPASSWORD
cleanup() {
  local rc=$?
  trap - EXIT
  if ! docker info >/dev/null 2>&1; then
    rc=1
  elif docker container inspect "$pg" >/dev/null 2>&1; then
    docker rm -f "$pg" > "$evidence/cleanup.stdout.log" 2> "$evidence/cleanup.stderr.log" || rc=1
    if docker container inspect "$pg" >/dev/null 2>&1; then rc=1; fi
  fi
  printf '%s\n' "$rc" > "$evidence/result.exit"
  exit "$rc"
}
trap cleanup EXIT
capture() {
  local phase="$1" rc=0
  shift
  "$@" > "$evidence/$phase.stdout.log" 2> "$evidence/$phase.stderr.log" || rc=$?
  printf '%s\n' "$rc" > "$evidence/$phase.exit"
  tail -20 "$evidence/$phase.stdout.log"
  if [ "$rc" != 0 ]; then tail -20 "$evidence/$phase.stderr.log"; fi
  return "$rc"
}
printf 'CleanPay=%s\n' "$GITHUB_SHA" > "$evidence/inputs.txt"
sha256sum "$root/.ci-subscription-lifecycle.mjs" "$root/package-lock.json" "$root/scripts/remnashop-v1/ci-subscription-fence/wait-postgres.mjs" "$root/scripts/remnashop-v1/"native-*-rehearsal.sql >> "$evidence/inputs.txt"
capture postgres-start docker run --detach --name "$pg" --publish 127.0.0.1::5432 \
  -e "POSTGRES_USER=$PGUSER" -e "POSTGRES_PASSWORD=$PGPASSWORD" -e "POSTGRES_DB=$PGDATABASE" \
  postgres:17-alpine@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73
docker inspect --format '{{.Image}}' "$pg" >> "$evidence/inputs.txt"
wait_ready() {
  local attempt port_mapping
  for ((attempt=0;attempt<60;attempt++)); do
    if port_mapping="$(docker port "$pg" 5432/tcp 2>/dev/null)" &&
       [[ "$port_mapping" =~ ^127\.0\.0\.1:[0-9]+$ ]]; then
      PGPORT="${port_mapping##*:}"
      export PGPORT
      if node "$root/scripts/remnashop-v1/ci-subscription-fence/wait-postgres.mjs"; then return 0; fi
    fi
    sleep 1
  done
  return 1
}
capture first-ready wait_ready
capture race node "$root/.ci-subscription-lifecycle.mjs" seed
capture postgres-restart docker restart "$pg"
capture second-ready wait_ready
capture resumed node "$root/.ci-subscription-lifecycle.mjs" restart
