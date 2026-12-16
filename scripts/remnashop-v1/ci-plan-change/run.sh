#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$GITHUB_WORKSPACE"
target="$root/isolated-remnashop/backend"
evidence="$RUNNER_TEMP/plan-change-evidence"
mkdir -p "$evidence"
export CLEANPAY_TEST_NODE
CLEANPAY_TEST_NODE="$(command -v node)"
export CLEANPAY_TEST_BRIDGE="$root/.ci-change-fixture.mjs"
export DATABASE_USER=cleanpay_ci DATABASE_NAME=postgres DATABASE_HOST=127.0.0.1 REDIS_HOST=127.0.0.1 REDIS_NAME=0
random_secret() { "$CLEANPAY_TEST_NODE" -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'; }
DATABASE_PASSWORD="$(random_secret)"
REDIS_PASSWORD="$(random_secret)"
CLEANPAY_FIXTURE_ROLE_PASSWORD="$(random_secret)"
export DATABASE_PASSWORD REDIS_PASSWORD CLEANPAY_FIXTURE_ROLE_PASSWORD
export APP_DOMAIN=synthetic-cleanpay.test APP_SECURE_COOKIES=false
export APP_CRYPT_KEY
APP_CRYPT_KEY="$("$target/.venv/bin/python" -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())')"
APP_JWT_SECRET="$(random_secret)"
export APP_JWT_SECRET APP_MEDIA_DIR="$RUNNER_TEMP/synthetic-media"
export BOT_API_URL=http://127.0.0.1:56029 REMNAWAVE_HOST=http://127.0.0.1:56029 REMNAWAVE_TOKEN=fixture-transport-only
export PYTHONPATH="$target" NODE_ENV=test
export NO_PROXY=127.0.0.1,localhost
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
pg="cp-fixture-pg-$GITHUB_RUN_ID"
valkey="cp-fixture-vk-$GITHUB_RUN_ID"
cleanup() {
  local rc=$?
  trap - EXIT
  local name
  : > "$evidence/cleanup.stdout.log"
  : > "$evidence/cleanup.stderr.log"
  if ! docker info >/dev/null 2>> "$evidence/cleanup.stderr.log"; then
    rc=1
  else
    for name in "$pg" "$valkey"; do
      if docker container inspect "$name" >/dev/null 2>&1; then
        docker rm -f "$name" >> "$evidence/cleanup.stdout.log" 2>> "$evidence/cleanup.stderr.log" || rc=1
        if docker container inspect "$name" >/dev/null 2>&1; then rc=1; fi
      fi
    done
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
  if [ "$rc" != 0 ]; then
    tail -40 "$evidence/$phase.stdout.log"
    tail -20 "$evidence/$phase.stderr.log"
  fi
  return "$rc"
}
mkdir -p "$APP_MEDIA_DIR"
{
  printf 'CleanPay=%s\nRemnaShop=%s\nrevision=%s\n' "$GITHUB_SHA" "$EXPECTED_REMNASHOP" "$EXPECTED_DB_REVISION"
  "$CLEANPAY_TEST_NODE" --version
  "$target/.venv/bin/python" --version
  sha256sum "$target/uv.lock" "$root/package-lock.json" "$CLEANPAY_TEST_BRIDGE" \
    "$root/scripts/remnashop-v1/ci-plan-change/fixture.py"
} > "$evidence/inputs.txt"
capture postgres-start docker run --detach --name "$pg" --publish 127.0.0.1::5432 \
  -e "POSTGRES_USER=$DATABASE_USER" -e "POSTGRES_PASSWORD=$DATABASE_PASSWORD" -e "POSTGRES_DB=$DATABASE_NAME" \
  postgres:17-alpine@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73
capture valkey-start docker run --detach --name "$valkey" --publish 127.0.0.1::6379 \
  valkey/valkey:9-alpine valkey-server --requirepass "$REDIS_PASSWORD" --save "" --appendonly no
docker inspect --format '{{.Image}}' "$pg" "$valkey" >> "$evidence/inputs.txt"
DATABASE_PORT="$(docker port "$pg" 5432/tcp | cut -d: -f2)"
REDIS_PORT="$(docker port "$valkey" 6379/tcp | cut -d: -f2)"
export DATABASE_PORT REDIS_PORT
wait_ready() {
  local attempt
  for ((attempt=0; attempt<60; attempt++)); do
    if docker exec "$pg" pg_isready -U "$DATABASE_USER" -d "$DATABASE_NAME" -h 127.0.0.1 \
      && docker exec -e VALKEYCLI_AUTH="$REDIS_PASSWORD" "$valkey" valkey-cli ping | grep -Fxq PONG; then
      return 0
    fi
    sleep 1
  done
  return 1
}
capture ready wait_ready
cd "$target"
capture upgrade "$target/.venv/bin/python" -m alembic -c alembic.ini upgrade head
capture db-revision docker exec -e PGPASSWORD="$DATABASE_PASSWORD" "$pg" psql -h 127.0.0.1 -U "$DATABASE_USER" -d "$DATABASE_NAME" -At -c 'SELECT version_num FROM alembic_version'
test "$(cat "$evidence/db-revision.stdout.log")" = "$EXPECTED_DB_REVISION"
dst=tests/modules/transactions/test_cleanpay_change_fixture.py
test ! -e "$dst"
cat tests/modules/transactions/test_public_router.py "$root/scripts/remnashop-v1/ci-plan-change/fixture.py" > "$dst"
sha256sum "$dst" >> "$evidence/inputs.txt"
capture test timeout 120s "$target/.venv/bin/python" -m pytest -q "$dst::test_cleanpay_changes_owned_plan_rub_then_restores_original" --junitxml="$evidence/result.junit.xml"
cat "$evidence/test.stdout.log"
