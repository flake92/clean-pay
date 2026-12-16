#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$GITHUB_WORKSPACE"
old="$root/upgrade-from/backend"
new="$root/upgrade-to/backend"
source_dir="$root/scripts/remnashop-v1/ci-upgrade"
evidence="$RUNNER_TEMP/upgrade-evidence"
private="$(mktemp -d "$RUNNER_TEMP/upgrade-private.XXXXXX")"
pg="cp-upgrade-fixture-$GITHUB_RUN_ID"
mkdir -p "$evidence"
export DATABASE_USER=cp_upgrade_fixture DATABASE_NAME=cp_upgrade_forward DATABASE_HOST=127.0.0.1
DATABASE_PASSWORD="$("$old/.venv/bin/python" -c 'import secrets; print(secrets.token_hex(32))')"
APP_CRYPT_KEY="$("$old/.venv/bin/python" -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())')"
APP_JWT_SECRET="$("$old/.venv/bin/python" -c 'import secrets; print(secrets.token_hex(32))')"
export DATABASE_PASSWORD APP_CRYPT_KEY APP_JWT_SECRET
export APP_DOMAIN=synthetic-upgrade.test APP_SECURE_COOKIES=false APP_MEDIA_DIR="$private/media"
export BOT_API_URL=http://127.0.0.1:56029 REMNAWAVE_HOST=http://127.0.0.1:56029 REMNAWAVE_TOKEN=fixture-no-network
export REDIS_HOST=127.0.0.1 REDIS_PORT=56029 REDIS_NAME=0 REDIS_PASSWORD=unused-no-connection
export NO_PROXY=127.0.0.1,localhost
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

capture() {
  local stage="$1" rc=0
  shift
  "$@" > "$evidence/$stage.stdout.log" 2> "$evidence/$stage.stderr.log" || rc=$?
  printf '%s\n' "$rc" > "$evidence/$stage.exit"
  if [ "$rc" != 0 ]; then
    tail -25 "$evidence/$stage.stdout.log"
    tail -25 "$evidence/$stage.stderr.log"
  fi
  return "$rc"
}
cleanup() {
  local rc=$?
  trap - EXIT
  if ! docker info >/dev/null 2>&1; then
    rc=1
  elif docker container inspect "$pg" >/dev/null 2>&1; then
    docker rm -f "$pg" > "$evidence/cleanup.stdout.log" 2> "$evidence/cleanup.stderr.log" || rc=1
    if docker container inspect "$pg" >/dev/null 2>&1; then rc=1; fi
  fi
  rm -rf -- "$private"
  printf '%s\n' "$rc" > "$evidence/result.exit"
  exit "$rc"
}
trap cleanup EXIT
mkdir -p "$APP_MEDIA_DIR"
{
  printf 'CleanPay=%s\nfrom=%s (%s)\nto=%s (%s)\n' "$GITHUB_SHA" "$FROM_SHA" "$FROM_REVISION" "$TO_SHA" "$TO_REVISION"
  sha256sum "$old/uv.lock" "$new/uv.lock" "$source_dir/seed.py" "$source_dir/projection.sql"
} > "$evidence/inputs.txt"
capture postgres-start docker run --detach --name "$pg" --publish 127.0.0.1::5432 \
  -e "POSTGRES_USER=$DATABASE_USER" -e "POSTGRES_PASSWORD=$DATABASE_PASSWORD" -e "POSTGRES_DB=$DATABASE_NAME" \
  postgres:17-alpine@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73
docker inspect --format '{{.Image}}' "$pg" >> "$evidence/inputs.txt"
DATABASE_PORT="$(docker port "$pg" 5432/tcp | cut -d: -f2)"
export DATABASE_PORT
wait_ready() {
  local n
  for ((n=0; n<60; n++)); do
    if docker exec "$pg" pg_isready -q -U "$DATABASE_USER" -d "$DATABASE_NAME" -h 127.0.0.1; then return 0; fi
    sleep 1
  done
  return 1
}
capture ready wait_ready
psql_fixture() {
  local db="$1"; shift
  docker exec -i -e PGPASSWORD="$DATABASE_PASSWORD" "$pg" psql -qAt -v ON_ERROR_STOP=1 \
    -h 127.0.0.1 -U "$DATABASE_USER" -d "$db" "$@"
}
revision() { psql_fixture "$1" -c 'SELECT version_num FROM alembic_version'; }
project() { psql_fixture "$1" < "$source_dir/projection.sql"; }
alembic_here() {
  local src="$1"; shift
  (cd "$src"; PYTHONPATH="$src" "$src/.venv/bin/python" -m alembic -c alembic.ini "$@")
}
capture baseline-migrate alembic_here "$old" upgrade head
capture baseline-revision revision cp_upgrade_forward
test "$(cat "$evidence/baseline-revision.stdout.log")" = "$FROM_REVISION"
capture seed env PYTHONPATH="$old" "$old/.venv/bin/python" "$source_dir/seed.py"
capture baseline-projection project cp_upgrade_forward

backup() {
  docker exec -e PGPASSWORD="$DATABASE_PASSWORD" "$pg" pg_dump -Fc --no-owner --no-acl \
    -h 127.0.0.1 -U "$DATABASE_USER" -d cp_upgrade_forward > "$private/baseline.dump" || return 1
  test -s "$private/baseline.dump"
}
capture backup backup
backup_sha="$(sha256sum "$private/baseline.dump" | cut -d' ' -f1)"
printf 'baseline-backup=%s\n' "$backup_sha" >> "$evidence/inputs.txt"

capture forward alembic_here "$new" upgrade head
capture candidate-revision revision cp_upgrade_forward
test "$(cat "$evidence/candidate-revision.stdout.log")" = "$TO_REVISION"
capture candidate-projection project cp_upgrade_forward
cmp "$evidence/baseline-projection.stdout.log" "$evidence/candidate-projection.stdout.log"

capture candidate-noop alembic_here "$new" upgrade head
capture noop-revision revision cp_upgrade_forward
test "$(cat "$evidence/noop-revision.stdout.log")" = "$TO_REVISION"
capture noop-projection project cp_upgrade_forward
cmp "$evidence/baseline-projection.stdout.log" "$evidence/noop-projection.stdout.log"

capture create-restore psql_fixture postgres -c 'CREATE DATABASE cp_upgrade_restore'
restore() {
  docker exec -i -e PGPASSWORD="$DATABASE_PASSWORD" "$pg" pg_restore --exit-on-error --no-owner --no-acl \
    -h 127.0.0.1 -U "$DATABASE_USER" -d cp_upgrade_restore < "$private/baseline.dump"
}
capture restore restore
capture restored-revision revision cp_upgrade_restore
test "$(cat "$evidence/restored-revision.stdout.log")" = "$FROM_REVISION"
capture restored-projection project cp_upgrade_restore
cmp "$evidence/baseline-projection.stdout.log" "$evidence/restored-projection.stdout.log"
capture original-after-restore revision cp_upgrade_forward
test "$(cat "$evidence/original-after-restore.stdout.log")" = "$TO_REVISION"
sha256sum "$evidence/"*-projection.stdout.log >> "$evidence/inputs.txt"
printf 'PASS %s -> %s -> repeat no-op; identical payment/owner/subscription projection; separate restore at %s; upgraded database stayed %s.\n' "$FROM_REVISION" "$TO_REVISION" "$FROM_REVISION" "$TO_REVISION" | tee "$evidence/verdict.txt"
