#!/usr/bin/env bash
# The Remnawave side of the move to RemnaShop 1.2: panel 2.x -> 3.x and back.
# Needs nothing but Docker, so it also runs on the panel's own server:
#   ssh root@panel 'bash -s upgrade' < panel.sh
# Commands: version | upgrade | rollback | mini-app | mini-app-rollback
set -Eeuo pipefail
umask 077

panel=${PANEL_CONTAINER:-remnawave}
database=${PANEL_DB_CONTAINER:-remnawave-db}
copy=${PANEL_COPY_DIR:-/var/backups/remnawave-move}
panel_tag=${PANEL_TAG:-3.4.11}
mini_app_tag=${MINI_APP_TAG:-4.0.1}
command=${1:-}

fail() { printf 'panel: %s\n' "$*" >&2; exit 1; }
say() { printf '  %s\n' "$*"; }
field() { docker inspect -f "$2" "$1" 2>/dev/null || true; }
label() { field "$1" "{{index .Config.Labels \"com.docker.compose.$2\"}}"; }
version() { docker exec "$panel" node -p "require('/opt/app/package.json').version" 2>/dev/null || true; }

# Sets dir, file and service of a container started by Docker Compose.
locate() {
  dir=$(label "$1" project.working_dir); file=$(label "$1" project.config_files); service=$(label "$1" service)
  [[ -n $dir && -n $service && -f $file ]] || fail "$1 was not started from a single compose file: do this part by hand"
}
compose() { docker compose --project-directory "$dir" -f "$file" "$@" </dev/null; }

# Changes the tag of one image in the compose file and proves that Compose sees it.
set_image() { # repository, tag
  sed -E "s#^([[:space:]]*image:[[:space:]]*[\"']?(docker\.io/|ghcr\.io/)?$1):[^\"'[:space:]#]+#\1:$2#" "$file" >"$copy/compose.new"
  cat "$copy/compose.new" >"$file"; rm -f "$copy/compose.new"
  compose config --images | grep -E "(^|/)$1:$2$" >/dev/null \
    || fail "cannot set $1:$2 in $file: the image is written there in an unusual way, change it by hand and repeat"
}
healthy() {
  local state
  for _ in $(seq 60); do
    state=$(field "$1" '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}')
    case "$state" in running/healthy) return 0 ;; exited/*|dead/*) return 1 ;; esac
    [[ $state != running/none ]] || { sleep 5; [[ $(field "$1" '{{.State.Running}}') == true ]]; return; }
    sleep 5
  done
  return 1
}
# A copy belongs to one attempt: the next upgrade must take its own.
used() {
  local name where
  where="$copy/used-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$where"
  for name in "$@"; do mv -- "$copy/$name" "$where/"; done
}
mini_app() { docker ps -a --format '{{.Names}} {{.Image}}' | awk '$2 ~ /remnawave-telegram-sub-mini-app/ && !found { print $1; found = 1 }'; }

case "$command" in
  version) version ;;
  upgrade)
    current=$(version); [[ -n $current ]] || fail "the container $panel does not answer"
    if [[ $current == 3.* ]]; then say "The panel is already $current"; exit 0; fi
    [[ $current == 2.* ]] || fail "panel $current is not supported"
    locate "$panel"
    [[ -f $dir/.env ]] || fail "$dir has no .env"
    grep -qE '^(APP_SECRET|JWT_AUTH_SECRET)=.' "$dir/.env" || fail "$dir/.env has neither JWT_AUTH_SECRET nor APP_SECRET"
    docker pull -q "$(field "$panel" '{{.Config.Image}}' | sed -E 's/@.*//; s/:[^:/]*$//'):$panel_tag" >/dev/null
    mkdir -p "$copy"
    # A copy of a half-upgraded panel must never replace the good one.
    if [[ ! -f $copy/complete ]]; then
      say "Saving panel $current to $copy"
      # shellcheck disable=SC2016 # expanded inside the container
      docker exec "$database" sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >"$copy/panel.dump"
      docker exec -i "$database" pg_restore --list <"$copy/panel.dump" >/dev/null || fail "the copy cannot be read; nothing was changed"
      cp -p "$dir/.env" "$copy/panel.env"; cp -p "$file" "$copy/panel.compose.yml"
      printf '%s\n' "$current" >"$copy/version"; field "$panel" '{{.Image}}' >"$copy/image"; touch "$copy/complete"
    fi
    say "Upgrading $current to $panel_tag"
    grep -q '^APP_SECRET=.' "$dir/.env" || sed -i -e '/^APP_SECRET=$/d' -e 's/^JWT_AUTH_SECRET=/APP_SECRET=/' "$dir/.env"
    # 3.x sends nodes a made-up TLS name; a gateway that routes by name then drops them. Keep what 2.x did.
    grep -q '^SERVICE_SNI_VERIFICATION=' "$dir/.env" || printf '\nSERVICE_SNI_VERIFICATION=false\n' >>"$dir/.env"
    set_image remnawave/backend "$panel_tag"
    # --no-deps: Compose must not recreate the panel's database.
    compose up -d --no-deps "$service"
    healthy "$panel" || { docker logs --tail 40 "$panel" >&2 || true; fail "the new panel did not start; the copy is in $copy"; }
    [[ $(version) == "$panel_tag" ]] || fail "expected panel $panel_tag, found $(version)"
    say "The panel is $panel_tag"
    ;;
  rollback)
    [[ -n $(field "$panel" '{{.Id}}') ]] || fail "there is no container $panel"
    locate "$panel"
    if [[ $(version) == 2.* ]]; then
      # Stopped before the new panel started: at most the two files had been changed.
      if [[ -f $copy/complete ]]; then cat "$copy/panel.env" >"$dir/.env"; cat "$copy/panel.compose.yml" >"$file"; used panel.env panel.compose.yml panel.dump version image complete; fi
      say "The panel is still $(version)"; exit 0
    fi
    [[ -f $copy/complete && -s $copy/panel.dump ]] || fail "no complete copy in $copy; nothing was changed"
    docker exec -i "$database" pg_restore --list <"$copy/panel.dump" >/dev/null || fail "the copy cannot be read; nothing was changed"
    say "Restoring panel $(cat "$copy/version")"
    docker stop "$panel" >/dev/null
    # shellcheck disable=SC2016 # expanded inside the container
    docker exec "$database" sh -c 'exec psql -Xq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d template1 -c "DROP DATABASE IF EXISTS \"$POSTGRES_DB\" WITH (FORCE)" -c "CREATE DATABASE \"$POSTGRES_DB\" TEMPLATE template0"' </dev/null
    # shellcheck disable=SC2016 # expanded inside the container
    docker exec -i "$database" sh -c 'exec pg_restore --exit-on-error -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <"$copy/panel.dump"
    cat "$copy/panel.env" >"$dir/.env"; cat "$copy/panel.compose.yml" >"$file"
    # A moving tag may name another build by now: start exactly the image that ran before.
    image=$(compose config --images | grep -E 'remnawave/backend' | sed -n 1p); old=$(cat "$copy/image")
    [[ -z $old ]] || ! docker image inspect "$old" >/dev/null 2>&1 || docker tag "$old" "$image" 2>/dev/null || true
    compose up -d --no-deps --force-recreate "$service"
    # What the 3.x panel cached must not reach the 2.x one.
    redis=$(compose config --services | grep -E '^remnawave-redis$|^redis$' | sed -n 1p || true)
    [[ -z $redis ]] || compose restart "$redis"
    healthy "$panel" || { docker logs --tail 40 "$panel" >&2 || true; fail "the old panel did not start; the copy is in $copy"; }
    used panel.env panel.compose.yml panel.dump version image complete
    say "The panel is $(version) again"
    ;;
  mini-app)
    name=$(mini_app); [[ -n $name ]] || { say "No mini app on this server"; exit 0; }
    [[ $(field "$name" '{{.Config.Image}}') != *":$mini_app_tag" ]] || { say "The mini app is already $mini_app_tag"; exit 0; }
    locate "$name"; mkdir -p "$copy"
    [[ -f $copy/mini-app.compose.yml ]] || cp -p "$file" "$copy/mini-app.compose.yml"
    set_image maposia/remnawave-telegram-sub-mini-app "$mini_app_tag"
    compose up -d --no-deps "$service"
    healthy "$name" || fail "the mini app did not start"
    say "The mini app is $mini_app_tag"
    ;;
  mini-app-rollback)
    [[ -f $copy/mini-app.compose.yml ]] || { say "The mini app was not changed"; exit 0; }
    name=$(mini_app); [[ -n $name ]] || fail "no mini app on this server"
    locate "$name"; cat "$copy/mini-app.compose.yml" >"$file"
    compose up -d --no-deps "$service"
    used mini-app.compose.yml
    say "The mini app is back on its old version"
    ;;
  *) fail "usage: panel.sh version | upgrade | rollback | mini-app | mini-app-rollback" ;;
esac
