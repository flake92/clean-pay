#!/usr/bin/env bash
# The whole move of docs/remnashop-1.2-move.ru.md on a throwaway machine: the fork's
# database, a real Remnawave going from 2.8 to 3.4, the released RemnaShop 1.2 and CleanPay's deploy.sh.
# Uses fixed container names and rewrites deploy/prod/.env: never run it on a server.
set -Eeuo pipefail
[[ ${CI:-} == true ]] || { echo "run.sh is for a disposable CI machine only" >&2; exit 1; }
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd -- "$here/../../../.." && pwd)
work=${WORK_DIR:?}; fork=${FORK_SOURCE:?}; stock=${STOCK_SOURCE:?}
image=ghcr.io/remnashop/remnashop:v1.2.1@sha256:06083bc8a55d729f3121264fbf0a30756e41e150b14ebbb479aad3876ce0338b
panel_2=ghcr.io/remnawave/backend:2.8.1@sha256:361f9bb0b183d4fcefea2f1f7163db490e2aa1ec3b4bdde016a9ab9229ce956b
panel_3=ghcr.io/remnawave/backend:3.4.11@sha256:a5b9f81fe2cfacec1c41bd2bb43fa1a5980228b81aa2e744be4adffa3a00135b
panel() { PANEL_IMAGE=$1 docker compose -f "$work/docker-compose.panel.yml" "${@:2}"; }
say() { printf '\n==== %s\n' "$*"; }
secret() { openssl rand -hex 24; }
failed() {
  say "FAILED, last lines of every container"
  for name in $(docker ps -a --format '{{.Names}}'); do printf '\n--- %s\n' "$name"; docker logs --tail 40 "$name" 2>&1 | cut -c1-400; done
}
trap failed ERR
mkdir -p "$work/edge" "$work/v1/logs" "$work/v1/backups"

say "Certificate and stand-ins"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=rehearsal" -keyout "$work/edge/tls.key" -out "$work/edge/tls.crt" \
  -addext "subjectAltName=DNS:api.yookassa.ru,DNS:shop.ci.clean-pay.dev,DNS:pay.ci.clean-pay.dev" 2>/dev/null
chmod 644 "$work/edge/tls.key"; cp "$here/edge.mjs" "$work/edge/"; cp "$here/docker-compose.panel.yml" "$work/"
webhook_secret=$(secret)$(secret)
curl -fsSL https://raw.githubusercontent.com/remnawave/backend/2.8.1/.env.sample -o "$work/panel.env"
sed -i "s/^JWT_AUTH_SECRET=.*/JWT_AUTH_SECRET=$(secret)$(secret)/; s/^JWT_API_TOKENS_SECRET=.*/JWT_API_TOKENS_SECRET=$(secret)$(secret)/; s/^SUB_PUBLIC_DOMAIN=.*/SUB_PUBLIC_DOMAIN=subscription.ci.clean-pay.dev/
  s/^PANEL_DOMAIN=.*/PANEL_DOMAIN=panel.ci.clean-pay.dev/; s/^WEBHOOK_ENABLED=.*/WEBHOOK_ENABLED=true/
  s|^WEBHOOK_URL=.*|WEBHOOK_URL=https://shop.ci.clean-pay.dev/api/v1/remnawave|; s/^WEBHOOK_SECRET_HEADER=.*/WEBHOOK_SECRET_HEADER=$webhook_secret/" "$work/panel.env"
printf '\nNODE_EXTRA_CA_CERTS=/edge/tls.crt\n' >>"$work/panel.env"
panel "$panel_2" up -d --wait --quiet-pull
PANEL_TOKEN=$(node "$here/panel.mjs" setup); export PANEL_TOKEN

say "Old shop: the fork's own database at revision 0064"
docker build -q -t remnashop-fork:rehearsal "$fork"
cp "$fork/docker-compose.prod.external.yml" "$fork/docker-compose.yml"
sed -i 's|^  image: ghcr.io/.*|  image: remnashop-fork:rehearsal|' "$fork/docker-compose.yml"
mkdir -p "$fork/logs" "$fork/assets" "$fork/backups"; chmod 777 "$fork/logs" "$fork/assets" "$fork/backups"
api_key=$(secret); service_key=$(secret)
crypt=$(openssl rand -base64 32 | tr '+/' '-_'); jwt=$(secret); database=$(secret); redis=$(secret)
cat >"$fork/.env" <<ENV
TASKIQ_DEPLOYMENT_ID=rehearsal
APP_DOMAIN=shop.ci.clean-pay.dev
APP_CRYPT_KEY=$crypt
APP_JWT_SECRET=$jwt
APP_API_KEY=$api_key
APP_AUTH_SERVICE_KEY=$service_key
BOT_TOKEN=123456:$(openssl rand -hex 17)a
BOT_SECRET_TOKEN=$(secret)
BOT_API_BASE_URL=http://edge:8080
WEB_ENABLED=true
BOT_OWNER_ID=1000
BOT_SUPPORT_USERNAME=support
REMNAWAVE_HOST=remnawave
REMNAWAVE_TOKEN=$PANEL_TOKEN
REMNAWAVE_WEBHOOK_SECRET=$webhook_secret
DATABASE_PASSWORD=$database
REDIS_PASSWORD=$redis
ENV
chmod 750 "$fork"; chmod 600 "$fork/.env"
printf 'networks:\n  remnawave-network: !override\n    name: remnawave-network\n    external: true\n' >"$fork/docker-compose.override.yml"
(cd "$fork" && docker compose up -d --wait --quiet-pull remnashop-db remnashop-redis \
  && docker compose run --rm --no-deps --entrypoint ./docker-migrate.sh remnashop-migration)
docker exec -i remnashop-db psql -Xq -v ON_ERROR_STOP=1 -U remnashop -d remnashop <"$here/../fixture-0064.sql"
healthy() { # container...
  for name in "$@"; do
    for _ in $(seq 90); do [[ $(docker inspect -f '{{.State.Health.Status}}' "$name") == healthy ]] && continue 2; sleep 2; done
    echo "$name is not healthy" >&2; return 1
  done
}
# The old shop runs once, so that it owns the bot and remembers it, as a shop in use does.
(cd "$fork" && docker compose up -d remnashop); healthy remnashop
curl -fsS http://127.0.0.1:8025/webhook | grep -q shop.ci.clean-pay.dev
original() { docker exec remnashop-db pg_dump -U remnashop -d remnashop | grep -vE '^.(un)?restrict' | sha256sum; }

say "The move, step by step as in the instructions"
cp "$stock/docker-compose.prod.external.yml" "$work/v1/docker-compose.yml"
sed -i "s|image: ghcr.io/remnashop/remnashop:latest\$|image: $image|; s|:latest-telegram\$|:v1.2.1-telegram|" "$work/v1/docker-compose.yml"
# Taken from the instructions themselves, so that they stay correct.
# shellcheck disable=SC2016 # Markdown fences, not a command substitution.
sed -n '/^   ```yaml$/,/^   ```$/p' "$root/docs/remnashop-1.2-move.ru.md" | sed '1d;$d;s/^   //' >"$work/v1/docker-compose.override.yml"
grep -q 'external: true' "$work/v1/docker-compose.override.yml"
proxy=$(openssl rand -hex 32)
cat >"$work/v1/.env" <<ENV
APP_DOMAIN=shop.ci.clean-pay.dev
APP_CRYPT_KEY=$crypt
APP_JWT_SECRET=$jwt
BOT_OWNER_ID=1000
CABINET_DOMAIN=pay.ci.clean-pay.dev
CABINET_PROXY_SECRET=$proxy
REMNAWAVE_HOST=remnawave
REMNAWAVE_TOKEN=$PANEL_TOKEN
REMNAWAVE_WEBHOOK_SECRET=$webhook_secret
DATABASE_NAME=remnashop_v1
DATABASE_PASSWORD=$database
REDIS_NAME=1
REDIS_PASSWORD=$redis
SSL_CERT_FILE=/opt/remnashop/logs/ca.crt
ENV
cp "$work/edge/tls.crt" "$work/v1/logs/ca.crt"; chmod -R a+rwX "$work/v1/logs" "$work/v1/backups"
move="$here/../move.sh"
MOVE_DB_CONTAINER=remnashop-db "$move" check
(cd "$fork" && docker compose rm --stop --force remnashop remnashop-taskiq-worker remnashop-taskiq-scheduler)
before=$(original)
# The panel: the old shop knows only 2.x, the new one only 3.x.
cp "$work/panel.env" "$work/panel-2.env"
docker exec remnawave-db pg_dump -Fc -U postgres -d postgres >"$work/remnawave-2.dump"; [[ -s $work/remnawave-2.dump ]]
sed -i 's/^JWT_AUTH_SECRET=/APP_SECRET=/' "$work/panel.env"
panel "$panel_3" up -d --wait --quiet-pull
docker network connect --alias remnashop-db remnawave-network remnashop-db
docker network connect --alias remnashop-redis remnawave-network remnashop-redis
MOVE_DB_CONTAINER=remnashop-db MOVE_STACK_DIR="$work/v1" MOVE_BACKUP_DIR="$work/move-backups" "$move" run
# The dashboard's mail form writes this row; the bot needs a real token, so it stays off.
docker exec -i remnashop-db psql -Xq -v ON_ERROR_STOP=1 -U remnashop -d remnashop_v1 -c \
  "INSERT INTO email_settings (id, host, port, security, from_address, rate_per_minute) VALUES (1, 'edge', 2525, 'NONE', 'shop@example.test', 60)"
(cd "$work/v1" && docker compose up -d --no-deps --wait --quiet-pull remnashop remnashop-worker remnashop-scheduler)
owner_password="Aa1$(openssl rand -hex 16)"
printf '%s\n' owner_ci "$owner_password" "$owner_password" | MOVE_STACK_DIR="$work/v1" "$move" owner
if printf '%s\n' second_ci "$owner_password" "$owner_password" | MOVE_STACK_DIR="$work/v1" "$move" owner; then
  echo "a second owner was registered" >&2; exit 1
fi

say "CleanPay through its own deploy.sh"
cd "$root"
node tests/fixtures/write-synthetic-production-env.mjs deploy/prod/.env
sed -i "s|^CLEAN_PAY_REMNASHOP_API=.*|CLEAN_PAY_REMNASHOP_API=v1|; s|^CLEAN_PAY_V1_API_ORIGIN=.*|CLEAN_PAY_V1_API_ORIGIN=https://shop.ci.clean-pay.dev|
  s|^CLEAN_PAY_V1_PROXY_SECRET=.*|CLEAN_PAY_V1_PROXY_SECRET=$proxy|
  s|^REMNASHOP_API_KEY=.*|REMNASHOP_API_KEY=$api_key|; s|^REMNASHOP_AUTH_SERVICE_KEY=.*|REMNASHOP_AUTH_SERVICE_KEY=$service_key|
  s|^REMNASHOP_ENV_FILE=.*|REMNASHOP_ENV_FILE=$fork/.env|
  s|^REMNASHOP_ENV_EXPECTED_UID=.*|REMNASHOP_ENV_EXPECTED_UID=$(id -u)|; s|^REMNASHOP_ENV_EXPECTED_GID=.*|REMNASHOP_ENV_EXPECTED_GID=$(id -g)|" deploy/prod/.env
# Only the rehearsal's private certificate authority is added to the container.
cp "$work/edge/tls.crt" "$work/ca.crt"
sed -i "s|^      CLEAN_PAY_RUNTIME_ROLE: application\$|&\n      NODE_EXTRA_CA_CERTS: /rehearsal-ca.crt|
  0,/^    ports:\$/s||    volumes:\n      - $work/ca.crt:/rehearsal-ca.crt:ro\n    ports:|" deploy/prod/docker-compose.yml
sudo sysctl -qw vm.overcommit_memory=1
echo "127.0.0.1 pay.ci.clean-pay.dev" | sudo tee -a /etc/hosts >/dev/null
CURL_CA_BUNDLE="$work/edge/tls.crt" ./deploy.sh up
clean_db=$(docker ps --filter label=com.docker.compose.project=clean-pay-prod --filter label=com.docker.compose.service=postgres --format '{{.Names}}')
CLEANPAY_DB_CONTAINER=$clean_db MOVE_DB_CONTAINER=remnashop-db "$move" accounts

say "A customer's path"
node "$here/journey.mjs"

say "The original database is untouched"
[[ $(original) == "$before" ]]
echo "ok   same content as before the move"

say "A backup from the menu brings the new shop and the panel back"
docker stop remnashop-worker remnashop-scheduler remnawave >/dev/null
mkdir -p "$work/menu-backups"; printf 'BACKUP_DIR=%s\n' "$work/menu-backups" >deploy/prod/menu.env
./menu.sh backup rehearsal
tar -tzf "$work"/menu-backups/*_rehearsal/remnashop-v1-media.tar.gz >/dev/null
docker stop remnashop >/dev/null
docker exec remnashop-db psql -Xq -U remnashop -d remnashop_v1 -c 'CREATE TABLE left_over (id int)'
docker exec remnawave-db psql -Xq -U postgres -d postgres -c 'CREATE TABLE left_over (id int)'
# The commands the menu prints are run as printed.
echo 1 | ./menu.sh restore-help | sed -n 's/^     \(docker exec.*\)$/\1/p' | grep -E 'remnashop-db|remnawave-db' >"$work/restore.sh"
[[ $(wc -l <"$work/restore.sh") == 4 ]]
bash -e "$work/restore.sh"
# Sorted: PostgreSQL dumps tables of a restored database in another order.
same() { # container, user, database, dump, pg_dump and pg_restore options
  diff <(docker exec -i "$1" pg_restore -f - "${@:5}" <"$4" | grep -vE '^.(un)?restrict|^--' | LC_ALL=C sort) \
    <(docker exec "$1" pg_dump -U "$2" -d "$3" "${@:5}" | grep -vE '^.(un)?restrict|^--' | LC_ALL=C sort)
}
copy=$(echo "$work"/menu-backups/*_rehearsal)
same remnashop-db remnashop remnashop_v1 "$copy/remnashop-v1.dump" --data-only
same remnawave-db postgres postgres "$copy/remnawave.dump" --data-only
# PostgreSQL may print a restored CHECK with other brackets: shown, not compared.
same remnashop-db remnashop remnashop_v1 "$copy/remnashop-v1.dump" --schema-only || true
same remnawave-db postgres postgres "$copy/remnawave.dump" --schema-only || true
[[ $(original) == "$before" ]]
echo "ok   both databases are as they were in the backup"

say "Back to the old shop, step by step as in the instructions"
# The new shop's bot stayed off here: take the bot over for it, or the old shop would never have lost it.
curl -fsS http://127.0.0.1:8025/bot1/setWebhook -d url=https://shop.ci.clean-pay.dev/new -d secret_token=new >/dev/null
./deploy.sh down
(cd "$work/v1" && docker compose rm --stop --force remnashop remnashop-admin-api remnashop-telegram remnashop-worker remnashop-scheduler)
sed -i 's|^CLEAN_PAY_REMNASHOP_API=.*|CLEAN_PAY_REMNASHOP_API=|' deploy/prod/.env
panel "$panel_3" stop remnawave
docker exec remnawave-db psql -Xq -v ON_ERROR_STOP=1 -U postgres -d template1 -c 'DROP DATABASE postgres WITH (FORCE)' -c 'CREATE DATABASE postgres'
docker exec -i remnawave-db pg_restore --exit-on-error -U postgres -d postgres <"$work/remnawave-2.dump"
cp "$work/panel-2.env" "$work/panel.env"
panel "$panel_2" up -d --wait --force-recreate remnawave remnawave-redis
echo BOT_RESET_WEBHOOK=true >>"$fork/.env"
(cd "$fork" && docker compose up -d); healthy remnashop remnashop-taskiq-worker remnashop-taskiq-scheduler
CURL_CA_BUNDLE="$work/edge/tls.crt" ./deploy.sh up
SERVICE_KEY=$service_key node "$here/rollback.mjs"
