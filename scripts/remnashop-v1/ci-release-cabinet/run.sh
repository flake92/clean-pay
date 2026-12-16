#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$GITHUB_WORKSPACE"
target="$root/isolated-remnashop/backend"
evidence="$RUNNER_TEMP/release-cabinet-evidence"
mkdir -p "$evidence"
export CLEANPAY_TEST_NODE
CLEANPAY_TEST_NODE="$(command -v node)"
export DATABASE_USER=cleanpay_ci DATABASE_NAME=postgres DATABASE_HOST=127.0.0.1 REDIS_HOST=127.0.0.1 REDIS_NAME=0
random_secret() { "$CLEANPAY_TEST_NODE" -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'; }
DATABASE_PASSWORD="$(random_secret)"
REDIS_PASSWORD="$(random_secret)"
export DATABASE_PASSWORD REDIS_PASSWORD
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
cabinetvalkey="cp-cabinet-vk-$GITHUB_RUN_ID"
app="cp-release-cabinet-$GITHUB_RUN_ID"
network="cp-isolated-cabinet-$GITHUB_RUN_ID"
sensitive="$(mktemp -d "$RUNNER_TEMP/cabinet-env.XXXXXX")"
fence="CPRELEASE-$GITHUB_RUN_ID"
runner_uid="$(id -u)"
fences_started=0
remove_checkout_fences() {
  local tool status=0
  if [ "$fences_started" = 0 ]; then return 0; fi
  for tool in iptables ip6tables; do
    if sudo -n "$tool" -w -C OUTPUT -m owner --uid-owner "$runner_uid" -j "$fence" >/dev/null 2>&1; then
      sudo -n "$tool" -w -D OUTPUT -m owner --uid-owner "$runner_uid" -j "$fence" || status=1
    fi
    if sudo -n "$tool" -w -S "$fence" >/dev/null 2>&1; then
      sudo -n "$tool" -w -F "$fence" && sudo -n "$tool" -w -X "$fence" || status=1
    fi
  done
  return "$status"
}
install_checkout_fences() {
  local tool
  for tool in iptables ip6tables; do sudo -n "$tool" -w -S OUTPUT >/dev/null || return 1; done
  # The runner is disposable. Install only after builds and dependency downloads.
  fences_started=1
  for tool in iptables ip6tables; do
    sudo -n "$tool" -w -N "$fence" || return 1
    sudo -n "$tool" -w -A "$fence" -o lo -j RETURN || return 1
    if [ "$tool" = iptables ]; then
      sudo -n "$tool" -w -A "$fence" -d "$ip/32" -p tcp --dport 4000 -j RETURN || return 1
      sudo -n "$tool" -w -A "$fence" -d "$ip/32" -m conntrack --ctstate ESTABLISHED -j RETURN || return 1
      sudo -n "$tool" -w -A "$fence" -m conntrack --ctdir ORIGINAL --ctorigdst 127.0.0.1/32 -j RETURN || return 1
    fi
    sudo -n "$tool" -w -A "$fence" -j REJECT || return 1
    sudo -n "$tool" -w -I OUTPUT 1 -m owner --uid-owner "$runner_uid" -j "$fence" || return 1
    sudo -n "$tool" -w -C OUTPUT -m owner --uid-owner "$runner_uid" -j "$fence" || return 1
    sudo -n "$tool" -w -C "$fence" -j REJECT || return 1
  done
  printf '%s\n' 'IPv4 and IPv6 egress denied outside approved local peers.'
}

cleanup() {
  local rc=$?
  trap - EXIT
  remove_checkout_fences > "$evidence/egress-cleanup.stdout.log" 2> "$evidence/egress-cleanup.stderr.log" || rc=1
  local name
  if docker container inspect "$app" >/dev/null 2>&1; then
    docker logs "$app" > "$evidence/app.stdout.log" 2> "$evidence/app.stderr.log" || rc=1
  fi
  rm -rf -- "$sensitive" || rc=1
  : > "$evidence/cleanup.stdout.log"
  : > "$evidence/cleanup.stderr.log"
  if ! docker info >/dev/null 2>> "$evidence/cleanup.stderr.log"; then
    rc=1
  else
    for name in "$app" "$pg" "$valkey" "$cabinetvalkey"; do
      if docker container inspect "$name" >/dev/null 2>&1; then
        docker rm -f "$name" >> "$evidence/cleanup.stdout.log" 2>> "$evidence/cleanup.stderr.log" || rc=1
        if docker container inspect "$name" >/dev/null 2>&1; then rc=1; fi
      fi
    done
    if docker network inspect "$network" >/dev/null 2>&1; then
      docker network rm "$network" >> "$evidence/cleanup.stdout.log" 2>> "$evidence/cleanup.stderr.log" || rc=1
    fi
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
  sha256sum "$target/uv.lock" "$target/tests/modules/cabinet_auth/test_email_code_routes.py" \
    "$root/scripts/remnashop-v1/ci-release-cabinet/fixture.py"
} > "$evidence/inputs.txt"
capture postgres-start docker run --detach --name "$pg" --publish 127.0.0.1::5432 \
  -e "POSTGRES_USER=$DATABASE_USER" -e "POSTGRES_PASSWORD=$DATABASE_PASSWORD" -e "POSTGRES_DB=$DATABASE_NAME" \
  public.ecr.aws/docker/library/postgres@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73
capture valkey-start docker run --detach --name "$valkey" --publish 127.0.0.1::6379 \
  ghcr.io/valkey-io/valkey@sha256:de31910896150d5e754a07d57d227cfdde4e258ddd0d1aa4607f2d2f95843715 valkey-server --requirepass "$REDIS_PASSWORD" --save "" --appendonly no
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
# This role is not used by the stock service or the normal CleanPay database.
checkout_password="$(random_secret)"
printf '::add-mask::%s\n' "$checkout_password"
export CLEAN_PAY_CABINET_TEST_CONTAINER="$app"
capture checkout-db docker exec "$pg" createdb -U "$DATABASE_USER" cleanpay_release_checkout
configure_checkout_journal() {
  docker exec -i "$pg" psql -v ON_ERROR_STOP=1 -U "$DATABASE_USER" -d cleanpay_release_checkout \
    < "$root/scripts/remnashop-v1/native-order-dispatch-rehearsal.sql"
}
capture checkout-journal configure_checkout_journal
configure_checkout_role() {
  printf "%s\n" \
    "CREATE ROLE cleanpay_release_checkout_app LOGIN PASSWORD '$checkout_password';" \
    "REVOKE ALL ON DATABASE cleanpay_release_checkout FROM PUBLIC;" \
    "GRANT CONNECT ON DATABASE cleanpay_release_checkout TO cleanpay_release_checkout_app;" \
    "REVOKE ALL ON ALL FUNCTIONS IN SCHEMA cleanpay_native_order_rehearsal FROM PUBLIC;" \
    "GRANT USAGE ON SCHEMA cleanpay_native_order_rehearsal TO cleanpay_release_checkout_app;" \
    "GRANT SELECT, INSERT ON cleanpay_native_order_rehearsal.dispatch TO cleanpay_release_checkout_app;" \
    "GRANT UPDATE (state, order_id) ON cleanpay_native_order_rehearsal.dispatch TO cleanpay_release_checkout_app;" \
    "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA cleanpay_native_order_rehearsal TO cleanpay_release_checkout_app;" \
    | docker exec -i "$pg" psql -v ON_ERROR_STOP=1 -U "$DATABASE_USER" -d cleanpay_release_checkout
}
capture checkout-role configure_checkout_role
export CLEAN_PAY_V1_RELEASE_CHECKOUT_DB_URL="postgresql://cleanpay_release_checkout_app:$checkout_password@postgres:5432/cleanpay_release_checkout"

# Network and certificates are per-run fixtures and never enter the evidence archive.
capture network docker network create --internal "$network"
capture link-postgres docker network connect --alias postgres "$network" "$pg"
# The stock service keeps authenticated Valkey; the bundled CleanPay service
# is reachable only inside this runner's private bridge and has no published port.
capture cabinet-valkey docker run --detach --name "$cabinetvalkey" \
  --network "$network" --network-alias redis \
  ghcr.io/valkey-io/valkey@sha256:de31910896150d5e754a07d57d227cfdde4e258ddd0d1aa4607f2d2f95843715 valkey-server --save "" --appendonly no
wait_cabinet_valkey() {
  local attempt
  for ((attempt=0;attempt<30;attempt++)); do
    if docker exec "$cabinetvalkey" valkey-cli ping | grep -Fxq PONG; then return 0; fi
    sleep 1
  done
  return 1
}
capture cabinet-valkey-ready wait_cabinet_valkey
CLEANPAY_TLS_BIND="$(docker network inspect --format '{{(index .IPAM.Config 0).Gateway}}' "$network")"
CLEANPAY_TLS_CERT="$sensitive/remnashop.pem"
CLEANPAY_TLS_KEY="$sensitive/remnashop.key"
export CLEANPAY_TLS_BIND CLEANPAY_TLS_CERT CLEANPAY_TLS_KEY
capture certificate openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 \
  -keyout "$CLEANPAY_TLS_KEY" -out "$CLEANPAY_TLS_CERT" \
  -subj '/CN=remnashop-cabinet.test' -addext 'subjectAltName=DNS:remnashop-cabinet.test'
chmod 0444 "$CLEANPAY_TLS_CERT"

export NEXT_PUBLIC_APP_URL=https://pay.ci.clean-pay.dev
export TURNSTILE_ENABLED=true TURNSTILE_SITE_KEY=ci-turnstile-site-key-not-real
export NEXT_PUBLIC_BRAND_NAME="Clean Pay" NEXT_PUBLIC_BRAND_LOGO_URL=/clean-pay-logo.png
export CLEAN_PAY_FIXTURE_PUBLIC_APP_URL="$NEXT_PUBLIC_APP_URL"
export CLEAN_PAY_FIXTURE_TURNSTILE_SITE_KEY="$TURNSTILE_SITE_KEY"
export CLEAN_PAY_FIXTURE_BRAND_NAME="$NEXT_PUBLIC_BRAND_NAME"
export CLEAN_PAY_FIXTURE_BRAND_LOGO_URL="$NEXT_PUBLIC_BRAND_LOGO_URL"
capture synthetic-env node tests/fixtures/write-synthetic-production-env.mjs "$sensitive/compose.env"
# Scope the runtime environment to the application, not the database bootstrap or peers.
node --input-type=module - "$sensitive/compose.env" "$sensitive/app.env" <<'ENV_JS'
import { readFileSync, writeFileSync } from "node:fs";
import { parseProductionEnvironmentFile } from "./runtime/production-env-rules.mjs";
const vars = parseProductionEnvironmentFile(readFileSync(process.argv[2], "utf8"));
for (const name of Object.keys(vars)) {
  if (/^(POSTGRES_|MIGRATION_DATABASE_URL$|RETENTION_DATABASE_URL$|HOLD_OPERATOR_DATABASE_URL$)/.test(name)) {
    delete vars[name];
  }
}
Object.assign(vars, {
  REDIS_URL: "redis://redis:6379/0",
  PAYMENT_RECONCILIATION_ENABLED: "false",
  CLEAN_PAY_RUNTIME_ROLE: "application",
  CLEAN_PAY_V1_ISOLATED_RELEASE_CABINET: "true",
  CLEAN_PAY_V1_ISOLATED_RELEASE_CHECKOUT: "true",
  CLEAN_PAY_V1_RELEASE_CHECKOUT_DB_URL: process.env.CLEAN_PAY_V1_RELEASE_CHECKOUT_DB_URL,
  CLEAN_PAY_V1_RELEASE_CHECKOUT_OFFER: "77063:30:50000",
  CLEAN_PAY_V1_API_ORIGIN: "https://remnashop-cabinet.test:8443",
  CLEAN_PAY_V1_REQUEST_CODE: "true",
  CLEAN_PAY_V1_NATIVE_SESSION: "true",
  CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: "true",
  CLEAN_PAY_V1_EMAIL_UI_PREVIEW: "true",
  CLEAN_PAY_V1_SUBSCRIPTION_LIST: "true",
  CLEAN_PAY_V1_SUBSCRIPTION_CONNECT: "true",
  CLEAN_PAY_V1_SUBSCRIPTION_DEVICES: "true",
  CLEAN_PAY_V1_BASE_CATALOG: "true",
  CLEAN_PAY_V1_BASE_QUOTE: "true",
  CLEAN_PAY_V1_CHANGE_QUOTE: "true",
  CLEAN_PAY_V1_RENEWAL_CATALOG: "true",
  CLEAN_PAY_V1_RENEWAL_QUOTE: "true",
  NODE_EXTRA_CA_CERTS: "/run/isolated-remnashop.pem",
});
writeFileSync(process.argv[3], Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
ENV_JS
capture build-contract-version node scripts/security/compute-public-build-contract.mjs --version
capture build-contract-hash node scripts/security/compute-public-build-contract.mjs
build_version="$(cat "$evidence/build-contract-version.stdout.log")"
build_hash="$(cat "$evidence/build-contract-hash.stdout.log")"
# Registry-only replacement for the pinned Node base on this disposable runner.
# Keep the tracked production Dockerfile byte-for-byte unchanged.
release_dockerfile="$sensitive/Dockerfile.runner-registry"
read -r first < "$root/Dockerfile"
[[ "$first" == 'FROM node:24.22.0-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS dependencies' ]]
{
  printf '%s\n' 'FROM public.ecr.aws/docker/library/node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS dependencies'
  tail -n +2 "$root/Dockerfile"
} > "$release_dockerfile"
sha256sum "$root/Dockerfile" "$release_dockerfile" >> "$evidence/inputs.txt"
capture app-build docker build --file "$release_dockerfile" --target runner \
  --tag "clean-pay:release-cabinet-$GITHUB_RUN_ID" \
  --build-arg CLEAN_PAY_RELEASE=local --build-arg CLEAN_PAY_REVISION="$GITHUB_SHA" \
  --build-arg CLEAN_PAY_PUBLIC_BUILD_CONTRACT_VERSION="$build_version" \
  --build-arg CLEAN_PAY_PUBLIC_BUILD_CONTRACT_SHA256="$build_hash" \
  --build-arg NEXT_PUBLIC_APP_URL="$NEXT_PUBLIC_APP_URL" \
  --build-arg TURNSTILE_ENABLED="$TURNSTILE_ENABLED" --build-arg TURNSTILE_WIDGET_ID="$TURNSTILE_SITE_KEY" \
  --build-arg NEXT_PUBLIC_BRAND_NAME="$NEXT_PUBLIC_BRAND_NAME" \
  --build-arg NEXT_PUBLIC_BRAND_LOGO_URL="$NEXT_PUBLIC_BRAND_LOGO_URL" .
capture app-start docker run --detach --name "$app" --network "$network" \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777 \
  --tmpfs /app/.next/cache:rw,noexec,nosuid,nodev,size=128m,mode=0700,uid=1001,gid=1001 \
  --add-host "remnashop-cabinet.test:$CLEANPAY_TLS_BIND" \
  --mount "type=bind,source=$CLEANPAY_TLS_CERT,target=/run/isolated-remnashop.pem,readonly" \
  --env-file "$sensitive/app.env" "clean-pay:release-cabinet-$GITHUB_RUN_ID"
ip="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$app")"
CLEANPAY_TEST_APP="http://$ip:4000"
export CLEANPAY_TEST_APP
export NO_PROXY="$NO_PROXY,$ip"
if ! capture app-ready curl --fail --silent --show-error --retry 15 --retry-connrefused \
  --retry-all-errors --retry-delay 1 --max-time 2 "$CLEANPAY_TEST_APP/api/health/liveness"; then
  docker inspect --format 'running={{.State.Running}} exit={{.State.ExitCode}}' "$app"
  exit 1
fi
{
  docker inspect --format '{{.Image}}' "$app" "$cabinetvalkey"
  sha256sum "$root/Dockerfile" "$root/scripts/remnashop-v1/ci-release-cabinet/run.sh"
} >> "$evidence/inputs.txt"

cd "$target"
capture upgrade "$target/.venv/bin/python" -m alembic -c alembic.ini upgrade head
capture db-revision docker exec -e PGPASSWORD="$DATABASE_PASSWORD" "$pg" psql -h 127.0.0.1 -U "$DATABASE_USER" -d "$DATABASE_NAME" -At -c 'SELECT version_num FROM alembic_version'
test "$(cat "$evidence/db-revision.stdout.log")" = "$EXPECTED_DB_REVISION"
dst=tests/modules/cabinet_auth/test_cleanpay_release_image_owned_read.py
test ! -e "$dst"
cat tests/modules/cabinet_auth/test_email_code_routes.py "$root/scripts/remnashop-v1/ci-release-cabinet/fixture.py" > "$dst"
sha256sum "$dst" >> "$evidence/inputs.txt"
capture outbound-fence install_checkout_fences
capture test timeout 150s "$target/.venv/bin/python" -m pytest -q -s --tb=short "$dst::test_cleanpay_release_image_owned_read" --junitxml="$evidence/result.junit.xml"
cat "$evidence/test.stdout.log"
