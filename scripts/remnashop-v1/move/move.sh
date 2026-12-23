#!/usr/bin/env bash
# Moves a fork 0064 database to RemnaShop 1.2 next to the original, on the same
# PostgreSQL server. The original database is only ever read: going back means
# starting the old stack again on the panel as it was. See docs/remnashop-1.2-move.ru.md.
set -Eeuo pipefail
umask 077

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
db_container=${MOVE_DB_CONTAINER:-remnashop-db}
db_user=${MOVE_DB_USER:-remnashop}
source_db=${MOVE_SOURCE_DB:-remnashop}
target_db=${MOVE_TARGET_DB:-remnashop_v1}
backup_dir=${MOVE_BACKUP_DIR:-./move-backups}
accept=${MOVE_ACCEPT:-}
check_db="${target_db}_check"

fail() { printf 'move: %s\n' "$*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }
for name in "$source_db" "$target_db" "$db_user"; do
  [[ $name =~ ^[a-z_][a-z0-9_]{0,50}$ ]] || fail "unsupported name: $name"
done
[[ $source_db != "$target_db" && $source_db != "$check_db" ]] || fail "the target must differ from the original"
[[ $accept =~ ^[a-z0-9_:,]*$ ]] || fail "MOVE_ACCEPT is a comma separated list of codes or code:id"

in_db() { docker exec -i "$db_container" "$@"; }
query() { in_db psql -XAtq -v ON_ERROR_STOP=1 -U "$db_user" -d "$1" -c "$2"; }
exists() { [[ $(query postgres "SELECT count(*) FROM pg_database WHERE datname = '$1'") == 1 ]]; }

copy_and_bridge() { # target, dump file
  # Joined with &&: bash ignores "set -e" in a function whose failure the caller handles.
  query postgres "CREATE DATABASE \"$1\" TEMPLATE template0" \
  && in_db pg_restore --exit-on-error --no-owner --no-privileges -U "$db_user" -d "$1" <"$2" \
  && { printf "SET bridge.database = '%s'; SET bridge.accept = '%s';\n" "$1" "$accept"; cat "$here/bridge-0064.sql"; } \
    | in_db psql -Xq -v ON_ERROR_STOP=1 -U "$db_user" -d "$1"
}
dump() { in_db pg_dump -Fc -U "$db_user" -d "$source_db" >"$1" && [[ -s $1 ]] || fail "the dump failed"; }

case "${1:-}" in
  check)
    # Safe while the shop is running: works on a throwaway copy.
    exists "$check_db" && fail "$check_db already exists: an earlier check was interrupted, inspect and drop it"
    file=$(mktemp); trap 'rm -f "$file"; query postgres "DROP DATABASE IF EXISTS \"$check_db\"" || true' EXIT
    say "Copying $source_db"; dump "$file"
    say "Checking the copy"; copy_and_bridge "$check_db" "$file"
    say "Ready to move. A running shop may still get new orders: they are checked again during the move."
    ;;
  run)
    stack=${MOVE_STACK_DIR:?set MOVE_STACK_DIR to the RemnaShop 1.2 compose directory}
    [[ -f $stack/docker-compose.yml && -f $stack/.env ]] || fail "$stack has no docker-compose.yml and .env"
    [[ $(sed -n 's/^DATABASE_NAME=//p' "$stack/.env" | tr -d "\"'") == "$target_db" ]] \
      || fail "set DATABASE_NAME=$target_db in $stack/.env, so that the new shop never opens the original"
    exists "$target_db" && fail "$target_db already exists: a move was already made or interrupted"
    [[ $(query postgres "SELECT count(*) FROM pg_stat_activity WHERE datname = '$source_db'") == 0 ]] \
      || fail "$source_db is in use: stop the old shop and CleanPay first, leave only the database running"
    # The fork keeps its database on a network of its own; the new shop must reach it by name.
    (cd "$stack" && docker compose run --rm --no-deps --entrypoint python remnashop -c \
      'import os,socket; socket.create_connection((os.environ.get("DATABASE_HOST","remnashop-db"), int(os.environ.get("DATABASE_PORT","5432"))), 5)') \
      || fail "the new shop cannot reach the database: connect it to the new shop's network and declare that network external, see the instructions. Nothing was changed"
    mkdir -p "$backup_dir"; file="$backup_dir/$source_db-$(date -u +%Y%m%dT%H%M%SZ).dump"
    say "Saving $file"; dump "$file"; sha256sum "$file" >"$file.sha256"
    say "Building $target_db"
    copy_and_bridge "$target_db" "$file" || fail "stopped; the original is unchanged. Drop $target_db before another run"
    say "Migrating with RemnaShop 1.2"
    # RemnaShop leaves this note after a failure and then refuses to try again; it spoke of a database dropped since.
    rm -f -- "$stack/backups/legacy-migration-failed.txt"
    (cd "$stack" && docker compose run --rm --no-deps --entrypoint python remnashop -m app.cli.legacy_guard) \
      || fail "RemnaShop refused; the original is unchanged. Fix the cause and drop $target_db before another run"
    say "Comparing the result"
    in_db psql -Xq -v ON_ERROR_STOP=1 -U "$db_user" -d "$target_db" <"$here/finish-1.2.sql" \
      || fail "the result is incomplete; do not start the new shop. The original is unchanged"
    say "Moved. Start RemnaShop 1.2, then CleanPay with CLEAN_PAY_REMNASHOP_API=v1."
    ;;
  owner)
    # The first to register owns the shop, so the public address stays closed and this asks from inside.
    stack=${MOVE_STACK_DIR:?set MOVE_STACK_DIR to the RemnaShop 1.2 compose directory}
    read -rp "Owner login: " login
    read -rsp "Password (hidden): " password; echo
    read -rsp "Password again: " again; echo
    [[ $password == "$again" ]] || fail "the passwords differ; nothing was changed"
    printf '%s\n%s\n' "$login" "$password" | (cd "$stack" && docker compose exec -T remnashop python -c '
import http.client, json, os, sys
login, password = sys.stdin.read().split("\n")[:2]
owner = {"login": login, "password": password}
try:
    # Since 1.3 the owner proves access to the server with this code; being here is the proof.
    from app.core.config import AppConfig
    from app.modules.auth import owner_setup_code
    owner["setup_code"] = owner_setup_code(AppConfig.get().jwt_secret.get_secret_value())
except ImportError:
    pass
connection = http.client.HTTPConnection("127.0.0.1", int(os.environ.get("APP_PORT", "5000")), timeout=20)
connection.request("POST", "/api/v1/auth/bootstrap", json.dumps(owner), {"Content-Type": "application/json"})
response = connection.getresponse()
body = json.loads(response.read() or b"{}")
if response.status == 409:
    sys.exit("the owner is already registered")
if response.status != 201:
    errors = body.get("errors") or body.get("detail") or body.get("message") or ""
    if isinstance(errors, list):
        errors = "; ".join(str(e.get("msg") or e.get("message") or "") for e in errors if isinstance(e, dict))
    sys.exit(f"RemnaShop refused ({response.status}): {errors}")
') || fail "the owner was not registered"
    say "The owner is registered. Sign in to the dashboard with this login."
    ;;
  accounts)
    # Read only. An e-mail known to CleanPay but not to the shop would open a new, empty account.
    clean_container=${CLEANPAY_DB_CONTAINER:?set CLEANPAY_DB_CONTAINER to the CleanPay PostgreSQL container}
    clean_user=${CLEANPAY_DB_USER:-$(docker exec "$clean_container" printenv POSTGRES_USER)} || fail "start the CleanPay PostgreSQL container first"
    clean_db=${CLEANPAY_DB_NAME:-$(docker exec "$clean_container" printenv POSTGRES_DB)} || fail "start the CleanPay PostgreSQL container first"
    exists "$target_db" || fail "$target_db does not exist: run the move first"
    list=$(mktemp); trap 'rm -f "$list"' EXIT
    docker exec -i "$clean_container" psql -XAtq -v ON_ERROR_STOP=1 -U "$clean_user" -d "$clean_db" -c \
      "COPY (SELECT \"remnashopUserId\", lower(btrim(email)) FROM \"WebUser\" WHERE \"remnashopUserId\" ~ '^[0-9]{1,9}\$' AND email IS NOT NULL AND \"emailVerified\") TO STDOUT" >"$list" \
      || fail "cannot read the CleanPay accounts"
    found=$({ echo 'CREATE TEMP TABLE clean (id integer, email text); COPY clean FROM STDIN;'; cat "$list"; echo '\.'
      echo "SELECT CASE WHEN u.id IS NULL THEN 'no account in the shop' WHEN u.email IS NULL THEN 'e-mail missing in the shop'
        ELSE 'another e-mail in the shop' END || ': user ' || c.id
        FROM clean c LEFT JOIN users u ON u.id = c.id WHERE u.id IS NULL OR u.email IS DISTINCT FROM c.email ORDER BY 1;"
    } | in_db psql -XAtq -v ON_ERROR_STOP=1 -U "$db_user" -d "$target_db") || fail "cannot compare the accounts"
    say "Compared $(wc -l <"$list") CleanPay accounts"
    [[ -z $found ]] || { printf '%s\n' "$found"; fail "run move.sh emails before opening the cabinet: it gives the shop the addresses it lacks"; }
    say "Every confirmed e-mail opens the same account."
    ;;
  emails)
    # The dashboard of 1.2 has no field for a customer's e-mail. Fills only empty ones, with the
    # address the customer confirmed in CleanPay, by RemnaShop's own rules for one mailbox.
    stack=${MOVE_STACK_DIR:?set MOVE_STACK_DIR to the RemnaShop 1.2 compose directory}
    clean_container=${CLEANPAY_DB_CONTAINER:?set CLEANPAY_DB_CONTAINER to the CleanPay PostgreSQL container}
    clean_user=${CLEANPAY_DB_USER:-$(docker exec "$clean_container" printenv POSTGRES_USER)} || fail "start the CleanPay PostgreSQL container first"
    clean_db=${CLEANPAY_DB_NAME:-$(docker exec "$clean_container" printenv POSTGRES_DB)} || fail "start the CleanPay PostgreSQL container first"
    exists "$target_db" || fail "$target_db does not exist: run the move first"
    list=$(mktemp); keys=$(mktemp); trap 'rm -f "$list" "$keys"' EXIT
    docker exec -i "$clean_container" psql -XAtq -v ON_ERROR_STOP=1 -U "$clean_user" -d "$clean_db" -c \
      "COPY (SELECT \"remnashopUserId\", lower(btrim(email)) FROM \"WebUser\" WHERE \"remnashopUserId\" ~ '^[0-9]{1,9}\$' AND email IS NOT NULL AND \"emailVerified\") TO STDOUT" >"$list" \
      || fail "cannot read the CleanPay accounts"
    (cd "$stack" && docker compose run --rm --no-deps -T --entrypoint python remnashop -c '
import sys
from app.core.utils.email import canonical_email
for line in sys.stdin:
    user, email = line.rstrip("\n").split("\t")
    print(user, email, canonical_email(email), sep="\t")') <"$list" >"$keys" || fail "cannot read the addresses with RemnaShop"
    [[ $(wc -l <"$list") == $(wc -l <"$keys") ]] || fail "RemnaShop read only a part of the addresses; nothing was changed"
    result=$({ echo 'BEGIN; CREATE TEMP TABLE clean (id integer, email text, canonical text); COPY clean FROM STDIN;'; cat "$keys"; echo '\.'
      echo "WITH filled AS (
          UPDATE users u SET email = c.email, email_canonical = c.canonical FROM clean c
          WHERE u.id = c.id AND u.email IS NULL
            AND NOT EXISTS (SELECT FROM users o WHERE o.email_canonical = c.canonical)
            AND (SELECT count(*) FROM clean d WHERE d.canonical = c.canonical) = 1
          RETURNING u.id)
        SELECT 'filled: user ' || id FROM filled ORDER BY id;
        SELECT CASE WHEN u.id IS NULL THEN 'no account in the shop' WHEN u.email IS NULL THEN 'the mailbox belongs to another customer'
          ELSE 'another e-mail in the shop' END || ': user ' || c.id
        FROM clean c LEFT JOIN users u ON u.id = c.id WHERE u.id IS NULL OR u.email IS DISTINCT FROM c.email ORDER BY 1;
        COMMIT;"
    } | in_db psql -XAtq -v ON_ERROR_STOP=1 -U "$db_user" -d "$target_db") || fail "cannot fill the addresses; nothing was changed"
    say "Compared $(wc -l <"$list") CleanPay accounts"
    [[ -z $result ]] || printf '%s\n' "$result"
    ;;
  panel)
    # Asks the panel the way the new shop will: proves the address, the token and the version at once.
    stack=${MOVE_STACK_DIR:?set MOVE_STACK_DIR to the RemnaShop 1.2 compose directory}
    (cd "$stack" && docker compose run --rm --no-deps -T --entrypoint python remnashop -c '
import asyncio
from app.cli.legacy.run import _panel_client
from app.core.config import AppConfig
async def main():
    async with _panel_client(AppConfig.get()) as client:
        answer = await client.get("/system/metadata")
        answer.raise_for_status()
        print("version", answer.json()["response"]["version"])
asyncio.run(main())' </dev/null 2>/dev/null) | sed -n 's/^version \([0-9][0-9.]*\).*$/\1/p'
    ;;
  push)
    # Before the new shop starts. Standard input: the fork's WEB_PUSH_VAPID_* lines.
    stack=${MOVE_STACK_DIR:?set MOVE_STACK_DIR to the RemnaShop 1.2 compose directory}
    domain=$(sed -n 's/^APP_DOMAIN=//p' "$stack/.env" | tr -d "\"'" | sed -E 's#^https?://##; s#/.*$##')
    (cd "$stack" && docker compose run --rm --no-deps -T --entrypoint python remnashop -c "$(cat "$here/push.py")" "$domain") \
      || fail "browser notifications were not carried; everything else is in place"
    ;;
  settings)
    stack=${MOVE_STACK_DIR:?set MOVE_STACK_DIR to the RemnaShop 1.2 compose directory}
    # Standard input as settings.py describes it; the program itself is the argument.
    (cd "$stack" && docker compose exec -T remnashop python -c "$(cat "$here/settings.py")") || fail "not every setting was accepted"
    ;;
  *) fail "usage: move.sh check | run | accounts | emails | push | panel | owner | settings" ;;
esac
