#!/usr/bin/env bash
# The move to the official RemnaShop 1.2 as items of menu.sh, which sources this file.
# Every step remembers that it is done (deploy/prod/move.env), so the move can be
# continued after a stop or a broken connection, or taken back. The steps are those
# of docs/remnashop-1.2-move.ru.md; the work is done by move.sh, panel.sh and deploy.sh.

# menu.sh owns the shared variables and calls these functions by name.
# shellcheck disable=SC2154,SC2317,SC2329

MV_DIR="$ROOT_DIR/scripts/remnashop-v1/move"
MV_STATE="$ROOT_DIR/deploy/prod/move.env"
MV_VERSION=v1.3.1
MV_COMPOSE_SHA256=658b06ce54209ab90443b90b5d228c4bb6b28d0523173e304c5710d449afa687
MV_PANEL_VERSION=3.4.11
MV_MINI_APP_VERSION=4.0.1
MV_STEPS=8

# ─── Память о пройденном ────────────────────────────────────────────────────

mv_get() { env_get "$MV_STATE" "$1" "${2:-}"; }

# Values are paths, numbers and codes; never a secret.
mv_set() {
  local name=$1 value=$2 tmp
  tmp=$(mktemp "$MV_STATE.XXXXXX") || die 'Не удалось сохранить состояние переезда.'
  if [ -f "$MV_STATE" ]; then grep -v "^$name=" "$MV_STATE" > "$tmp" || true; fi
  printf '%s=%s\n' "$name" "$value" >> "$tmp"
  mv -f -- "$tmp" "$MV_STATE"
}

mv_stage() { mv_get STAGE 0; }
mv_done() { mv_set STAGE "$1"; journal remnashop-move "step $1 ok"; }
mv_work() { mv_get WORK_DIR "$BACKUP_DIR/remnashop-move"; }
mv_v1_dir() { mv_get V1_DIR "$(dirname -- "$ROOT_DIR")/remnashop-v1"; }

mv_script() {
  MOVE_DB_CONTAINER=$RS_DB MOVE_DB_USER=$(env_get "$REMNASHOP_DIR/.env" DATABASE_USER remnashop) \
  MOVE_SOURCE_DB=$(env_get "$REMNASHOP_DIR/.env" DATABASE_NAME remnashop) MOVE_TARGET_DB=remnashop_v1 \
  MOVE_STACK_DIR=$(mv_v1_dir) MOVE_BACKUP_DIR="$(mv_work)/database" MOVE_ACCEPT=$(mv_get ACCEPT) \
  CLEANPAY_DB_CONTAINER=$(cp_container postgres) bash "$MV_DIR/move.sh" "$@"
}

mv_v1_compose() { (cd "$(mv_v1_dir)" && docker compose "$@"); }

# Database of the new shop; empty when there is none yet.
mv_target_exists() {
  [ "$(db_query "$RS_DB" "SELECT count(*) FROM pg_database WHERE datname = 'remnashop_v1'" postgres 2>/dev/null)" = 1 ]
}

mv_wait_healthy() { # container...
  local name state i
  for name in "$@"; do
    for i in $(seq 1 90); do
      state=$(container_field "$name" '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}')
      printf '\r  %s: %s (%s/90)          ' "$name" "$state" "$i"
      case "$state" in running/healthy|running/none) break ;; exited/*|dead/*) printf '\n'; return 1 ;; esac
      [ "$i" -lt 90 ] || { printf '\n'; return 1; }
      sleep 4
    done
  done
  printf '\n'
}

# ─── Панель: на этом сервере или на другом ──────────────────────────────────

mv_panel_local() { container_exists "$RW_CONTAINER"; }
mv_mini_app_local() { docker ps -a --format '{{.Image}}' | grep 'remnawave-telegram-sub-mini-app' >/dev/null; }

mv_valid_ssh() { printf '%s' "$1" | grep -E '^[A-Za-z0-9_][A-Za-z0-9@._-]*( -p [0-9]{1,5})?$' >/dev/null; }

# Runs panel.sh for a command here, over SSH, or lets the owner run it by hand.
mv_panel() { # command, state key of the SSH address, what it is
  local command=$1 key=$2 what=$3 address target=()
  if { [ "$key" = PANEL_SSH ] && mv_panel_local; } || { [ "$key" = MINI_APP_SSH ] && mv_mini_app_local; }; then
    PANEL_CONTAINER=$RW_CONTAINER PANEL_DB_CONTAINER=$RW_DB PANEL_COPY_DIR="$(mv_work)/panel" \
      PANEL_TAG=$MV_PANEL_VERSION MINI_APP_TAG=$MV_MINI_APP_VERSION bash "$MV_DIR/panel.sh" "$command"
    return
  fi
  address=$(mv_get "$key")
  say ''
  note "$what — на другом сервере. Меню может выполнить этот шаг по SSH: оно запустит там panel.sh,"
  note 'который сам сделает копию. Пароль, если он нужен, спросит SSH; меню его не видит и не сохраняет.'
  address=$(ask_value 'Адрес, например root@panel.example.com -p 22 («нет» — выполню сам)' "${address:-нет}")
  case "$address" in
    нет|Нет|n|no)
      say ''
      say "  Скопируйте на тот сервер файл $MV_DIR/panel.sh и выполните там:"
      say "     bash panel.sh $command"
      ask_yes_no 'Выполнено, и команда завершилась без ошибок?' no || die 'Шаг не пройден. Когда будет готово, выберите «Начать или продолжить переезд».'
      return 0 ;;
  esac
  mv_valid_ssh "$address" || die 'Адрес должен быть вида user@host или user@host -p 22.'
  mv_set "$key" "$address"
  read -r -a target <<< "$address"
  # shellcheck disable=SC2029 # the command is one of ours and is meant to expand here
  ssh "${target[@]}" "bash -s -- $command" < "$MV_DIR/panel.sh"
}

# ─── Reverse proxy ──────────────────────────────────────────────────────────

mv_domain() { env_get "$REMNASHOP_DIR/.env" APP_DOMAIN | sed -E 's#^https?://##; s#/.*$##'; }

mv_caddy_container() {
  local name
  { docker ps --format '{{.Names}}' 2>/dev/null || true; } | { grep -i caddy || true; } | while IFS= read -r name; do
    docker inspect -f '{{$name := .Name}}{{range .Mounts}}{{if eq .Destination "/etc/caddy/Caddyfile"}}{{$name}} {{.Source}}{{end}}{{end}}' "$name" 2>/dev/null
  done | awk -v file="$1" '$2 == file && !found { sub("^/", "", $1); print $1; found = 1 }'
}

# Prints the Caddyfile with the rules RemnaShop 1.2 needs. The shop's own site gets all three;
# any other site that leads to the shop only closes the owner's registration.
# Fails when the shop's site or its address is not written in a way it understands.
mv_caddy_rules() { # Caddyfile, shop domain, the bot's port on the host
  awk -v domain="$2" -v port="${3:-5001}" '
    function count(text, what) { return gsub(what, "", text) }
    function own(line, parts, n, i, name) {
      sub(/\{[ \t]*$/, "", line); n = split(line, parts, /[ \t,]+/)
      for (i = 1; i <= n; i++) { name = parts[i]; sub(/^https?:\/\//, "", name); sub(/:[0-9]+$/, "", name); if (name == domain) return 1 }
      return 0
    }
    function flush(  i, text, host, bot) {
      host = ""
      for (i = 1; i <= size; i++) {
        text = block[i]; sub(/#.*/, "", text)
        if (text ~ /reverse_proxy/ && match(text, /(remnashop|localhost|127\.0\.0\.1|host\.docker\.internal|172\.[0-9]+\.[0-9]+\.[0-9]+):5000/)) {
          host = substr(text, RSTART, RLENGTH); sub(/:5000$/, "", host); break
        }
      }
      print block[1]
      if (host != "") {
        if (mine) {
          found = 1; bot = (host == "remnashop") ? "remnashop-telegram:5001" : host ":" port
          print "  # RemnaShop 1.2: the bot has a container of its own"
          print "  handle /api/v1/telegram {\n    reverse_proxy " bot "\n  }"
          print "  handle /metrics {\n    respond 404\n  }"
        }
        print "  # RemnaShop 1.2: the owner is registered only from the server itself"
        print "  handle /api/v1/auth/bootstrap {\n    respond 403\n  }"
      }
      for (i = 2; i <= size; i++) print block[i]
      size = 0
    }
    {
      text = $0; sub(/(^|[ \t])#.*/, "", text)
      if (depth == 0 && text ~ /[^ \t{].*\{[ \t]*$/ && text !~ /^[ \t]*\(/) { mine = own(text); inside = 1 }
      depth += count(text, "[{]") - count(text, "[}]")
      if (inside) { block[++size] = $0; if (depth == 0) { flush(); inside = 0 } } else print
    }
    END { exit (found && !size && depth == 0) ? 0 : 3 }
  ' "$1"
}

mv_caddy_apply() { # container, file on the host, new content
  cat -- "$3" > "$2" \
    && docker exec "$1" caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>&1 \
    && docker exec "$1" caddy reload --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>&1
}

mv_print_rules() {
  cat <<EOF
  Добавьте в сайт $(mv_domain) вашего reverse proxy (пример для Caddy в Docker):

      handle /api/v1/telegram {
        reverse_proxy remnashop-telegram:5001
      }
      handle /metrics {
        respond 404
      }
      handle /api/v1/auth/bootstrap {
        respond 403
      }

  Если proxy работает на самом сервере, вместо имени контейнера — localhost:$(mv_get BOT_PORT 5001).
EOF
}

# 403 now, with the shop stopped, can only come from the proxy's own rule.
mv_registration_closed() {
  local code i
  for i in 1 2 3 4; do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST -H 'content-type: application/json' -d '{}' \
      "https://$(mv_domain)/api/v1/auth/bootstrap" || true)
    [ "$code" != 403 ] || return 0
    sleep 3
  done
  printf '%s' "${code:-000}"
  return 1
}

mv_proxy_forward() {
  local file container work new code
  work=$(mv_work); file=$(detect_caddyfile); container=''
  [ -z "$file" ] || container=$(mv_caddy_container "$file")
  if [ -n "$container" ] && [ "$(mv_get PROXY)" != manual ]; then
    [ -f "$work/Caddyfile.before" ] || cp -p -- "$file" "$work/Caddyfile.before"
    new="$work/Caddyfile.new"
    if mv_caddy_rules "$work/Caddyfile.before" "$(mv_domain)" "$(mv_get BOT_PORT 5001)" > "$new"; then
      say '  В настройку Caddy добавятся строки:'
      { diff "$work/Caddyfile.before" "$new" || true; } | sed -n 's/^> /      /p'
      if mv_caddy_apply "$container" "$file" "$new"; then
        mv_set PROXY caddy; mv_set PROXY_FILE "$file"
        ok "Caddy принял новую настройку ($file)"
      else
        cat -- "$work/Caddyfile.before" > "$file"
        docker exec "$container" caddy reload --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true
        warn 'Caddy не принял новую настройку, прежняя возвращена.'
        container=''
      fi
    else
      warn "Не удалось понять, как в $file описан сайт $(mv_domain)."
      container=''
    fi
  else
    container=''
  fi
  if [ -z "$container" ]; then
    mv_set PROXY manual
    mv_print_rules
    ask_yes_no 'Правила добавлены, proxy перезагружен?' no || die 'Без этих правил новый магазин запускать нельзя: владельцем станет первый, кто его откроет.'
  fi
  if code=$(mv_registration_closed); then ok 'Регистрация владельца закрыта снаружи (ответ 403)'
  elif [ "$code" = 000 ]; then
    warn "Сервер не может открыть https://$(mv_domain) сам. Откройте с другого компьютера:"
    say "     curl -X POST -o /dev/null -w '%{http_code}' https://$(mv_domain)/api/v1/auth/bootstrap"
    type_to_confirm 403 || die 'Нужен ответ 403: иначе владельцем нового магазина может стать посторонний.'
  else
    die "https://$(mv_domain)/api/v1/auth/bootstrap отвечает $code, а нужно 403: регистрация владельца открыта всем. Исправьте правило в reverse proxy и продолжите переезд."
  fi
}

mv_proxy_back() {
  local file container
  if [ "$(mv_get PROXY)" = caddy ]; then
    file=$(mv_get PROXY_FILE); container=$(mv_caddy_container "$file")
    if [ -n "$container" ] && mv_caddy_apply "$container" "$file" "$(mv_work)/Caddyfile.before"; then ok 'Прежняя настройка Caddy возвращена'
    else warn "Верните настройку Caddy сами: $(mv_work)/Caddyfile.before → $file"
    fi
  elif [ -n "$(mv_get PROXY)" ]; then
    warn "Верните прежнюю настройку reverse proxy для $(mv_domain): бот старого магазина отвечает на порту 5000, а не 5001."
    ask_yes_no 'Настройка возвращена?' no || die 'Откат остановлен. Верните настройку и повторите «Откатить переезд».'
  fi
}

# ─── 1. Подготовка ──────────────────────────────────────────────────────────

# Copies whole lines, so that quoting stays as the owner wrote it.
mv_copy_lines() { # file, name...
  local file=$1 name
  shift
  for name in "$@"; do { grep -E "^$name=" "$file" || true; } | tail -n 1; done
}

mv_write_env() {
  local dir=$1 old="$REMNASHOP_DIR/.env" redis domain
  for domain in APP_DOMAIN APP_CRYPT_KEY BOT_OWNER_ID REMNAWAVE_TOKEN REMNAWAVE_WEBHOOK_SECRET DATABASE_PASSWORD; do
    [ -n "$(env_get "$old" "$domain")" ] || die "В $old не заполнено $domain — без него переезд невозможен."
  done
  redis=$(env_get "$old" REDIS_NAME 0)
  if [ "$redis" = 1 ]; then redis=2; else redis=1; fi
  domain=$(printf '%s' "$(cp_env APP_URL)" | sed -E 's#^https?://##; s#[/:].*$##')
  [ -n "$domain" ] || die 'В настройках Clean Pay не заполнен APP_URL.'
  {
    printf '# Создано меню Clean Pay для переезда. Значения взяты из настроек прежнего магазина.\n'
    mv_copy_lines "$old" APP_DOMAIN APP_CRYPT_KEY APP_PORT BOT_OWNER_ID \
      REMNAWAVE_HOST REMNAWAVE_TOKEN REMNAWAVE_WEBHOOK_SECRET REMNAWAVE_CADDY_TOKEN REMNAWAVE_COOKIE \
      REMNAWAVE_CF_CLIENT_ID REMNAWAVE_CF_CLIENT_SECRET \
      DATABASE_HOST DATABASE_PORT DATABASE_USER DATABASE_PASSWORD REDIS_HOST REDIS_PORT REDIS_PASSWORD
    printf 'DATABASE_NAME=remnashop_v1\nREDIS_NAME=%s\n' "$redis"
    printf 'APP_JWT_SECRET=%s\n' "$(openssl rand -base64 48 | tr -d '\n')"
    printf 'CABINET_DOMAIN=%s\nCABINET_PROXY_SECRET=%s\n' "$domain" "$(openssl rand -hex 32)"
  } > "$dir/.env"
  chmod 600 "$dir/.env"
}

# The fork's older compose files publish its database on 5001, the port of the new bot.
# Only the number on the host changes; inside Docker the bot stays on 5001.
mv_free_port() { # wanted port, then others to try
  local port busy
  busy=$({ ss -ltnH 2>/dev/null || true; } | awk '{ sub(/.*:/, "", $4); print $4 }')
  for port in "$@"; do
    printf '%s\n' "$busy" | grep -x "$port" >/dev/null || { printf '%s' "$port"; return 0; }
  done
  return 1
}

mv_write_stack() {
  local dir=$1 tmp bot metrics hosts
  bot=$(mv_free_port 5001 5011 5012 5013 5014) || die 'Заняты порты 5001 и 5011–5014: освободите один из них для бота.'
  metrics=$(mv_free_port 9110 9111 9112 9113) || die 'Заняты порты 9110–9113: освободите один из них.'
  mv_set BOT_PORT "$bot"
  mkdir -p "$dir" || die "Не удалось создать $dir"
  chmod 700 "$dir"
  # The image's user is not root and writes here.
  mkdir -p "$dir/logs" "$dir/backups"; chmod 777 "$dir/logs" "$dir/backups"
  if [ -f "$dir/docker-compose.yml" ]; then
    # Prepared by an earlier menu and not moved yet: the file is the same, only the pinned version is older.
    sed -i -E "s#(remnashop/remnashop:)v1\.(2\.1|3\.0)(-telegram)?\$#\1$MV_VERSION\3#" "$dir/docker-compose.yml"
    ok "$dir/docker-compose.yml уже есть — оставляю"
  else
    tmp=$(mktemp "$dir/compose.XXXXXX")
    curl -fsSL --max-time 60 -o "$tmp" \
      "https://raw.githubusercontent.com/remnashop/remnashop/$MV_VERSION/docker-compose.prod.internal.yml" \
      || { rm -f -- "$tmp"; die "Не удалось скачать docker-compose.yml RemnaShop $MV_VERSION с GitHub."; }
    [ "$(sha256sum "$tmp" | cut -d' ' -f1)" = "$MV_COMPOSE_SHA256" ] \
      || { rm -f -- "$tmp"; die 'Скачанный docker-compose.yml отличается от проверенного. Ничего не изменено.'; }
    sed -e "s#remnashop/remnashop:latest-telegram\$#remnashop/remnashop:$MV_VERSION-telegram#" \
      -e "s#remnashop/remnashop:latest\$#remnashop/remnashop:$MV_VERSION#" "$tmp" > "$dir/docker-compose.yml"
    rm -f -- "$tmp"
    ok "docker-compose.yml RemnaShop $MV_VERSION"
  fi
  # The old shop may reach the panel by a local address: over the internet reading every client can time out.
  hosts=$(docker inspect -f '{{range .HostConfig.ExtraHosts}}{{println .}}{{end}}' remnashop 2>/dev/null \
    | grep -E '^[A-Za-z0-9.-]+[:=][0-9A-Za-z.:-]+$' | sed 's/^/      - "/; s/$/"/') || hosts=''
  [ -z "$hosts" ] || { hosts=$(printf '\n    extra_hosts:\n%s' "$hosts"); note 'Локальные адреса серверов (extra_hosts) взяты из прежнего магазина.'; }
  # Without this file Compose may recreate the network the panel is on. The database and Redis are the old shop's.
  cat > "$dir/docker-compose.override.yml" <<EOF
services:
  remnashop:
    restart: unless-stopped$hosts
  remnashop-scheduler:
    restart: unless-stopped$hosts
  remnashop-telegram:$hosts
    ports: !override
      - 127.0.0.1:$bot:5001
  remnashop-worker:$hosts
    ports: !override
      - 127.0.0.1:$metrics:9110
networks:
  remnawave-network: !override
    name: remnawave-network
    external: true
volumes:
  remnashop-db-data: !override
    name: remnashop-db-data
    external: true
  remnashop-redis-data: !override
    name: remnashop-redis-data
    external: true
EOF
  if [ -f "$dir/.env" ]; then ok "$dir/.env уже есть — оставляю"
  else mv_write_env "$dir"; ok "$dir/.env — ключи и адреса из прежнего магазина, новые секреты созданы"
  fi
  [ "$(env_get "$dir/.env" DATABASE_NAME)" = remnashop_v1 ] || die "В $dir/.env должно быть DATABASE_NAME=remnashop_v1, чтобы новый магазин не открыл старую базу."
  [ "$(env_get "$dir/.env" APP_CRYPT_KEY)" = "$(env_get "$REMNASHOP_DIR/.env" APP_CRYPT_KEY)" ] \
    || die "APP_CRYPT_KEY в $dir/.env отличается от прежнего магазина: настройки платёжных систем не прочитаются."
  [ -n "$(env_get "$dir/.env" CABINET_PROXY_SECRET)" ] || die "В $dir/.env не заполнен CABINET_PROXY_SECRET."
  [ "$(env_get "$dir/.env" REDIS_NAME 0)" != "$(env_get "$REMNASHOP_DIR/.env" REDIS_NAME 0)" ] \
    || die "REDIS_NAME в $dir/.env должен отличаться от прежнего магазина."
  (cd "$dir" && docker compose config --quiet) || die "docker compose не принимает настройки в $dir."
}

mv_require_fork() {
  cp_installed || die 'Clean Pay не установлен: переезжать нечему.'
  need_docker
  ! rs_v1 || die 'Clean Pay уже работает с RemnaShop 1.2. Вернуться назад — пункт «Откатить переезд».'
  [ -f "$REMNASHOP_DIR/.env" ] && [ -f "$RS_COMPOSE" ] || die "Не найден прежний магазин в $REMNASHOP_DIR (путь меняется в «Настройках меню»)."
  container_running "$RS_DB" || die "База прежнего магазина ($RS_DB) не запущена."
  local schema
  schema=$(db_query "$RS_DB" 'SELECT version_num FROM alembic_version' 2>/dev/null || true)
  [ "$(rev_num "$schema")" -eq 64 ] \
    || die "Схема магазина ${schema:-?}, а переезд проверен со схемой 0064. Сначала обновите Remnashop до main (пункт 9)."
}

mv_prepare() {
  title 'Подготовка к переезду на RemnaShop 1.2' 'Сайт и магазин продолжают работать, данные не меняются'
  mv_require_fork
  [ "$(mv_stage)" -eq 0 ] || die 'Переезд уже начат: выберите «Начать или продолжить переезд» или «Откатить переезд».'
  local dir name version

  step 1 5 'Папка нового магазина'
  dir=$(ask_value 'Где развернуть RemnaShop 1.2' "$(mv_v1_dir)")
  valid_abs_path "$dir" || die 'Нужен абсолютный путь без пробелов.'
  [ "$dir" != "$REMNASHOP_DIR" ] || die 'Папка должна отличаться от папки прежнего магазина: она нужна для отката.'
  mv_write_stack "$dir"
  mv_set V1_DIR "$dir"
  mv_set WORK_DIR "$BACKUP_DIR/remnashop-move"
  mkdir -p "$(mv_work)"; chmod 700 "$(mv_work)"

  step 2 5 'Проверки сервера'
  docker network inspect remnawave-network >/dev/null 2>&1 || die 'Нет Docker-сети remnawave-network, а RemnaShop 1.2 работает в ней.'
  ok "Порт для бота на этом сервере: $(mv_get BOT_PORT)"
  if mv_panel_local; then
    version=$(rw_version "$RW_CONTAINER")
    case "$version" in
      2.*) ok "Панель Remnawave $version на этом сервере: меню обновит её до $MV_PANEL_VERSION само" ;;
      *) die "Панель ${version:-не отвечает}; для переезда нужна 2.x." ;;
    esac
  else note "Панели на этом сервере нет: во время переезда меню обновит её до $MV_PANEL_VERSION по SSH или подскажет команду."
  fi
  if docker ps --format '{{.Image}}' | grep 'remnawave/subscription-page' >/dev/null; then
    note 'На сервере есть страница подписки remnawave/subscription-page: проверьте её после переезда.'
    note 'Для панели 3.x выпущена версия 8.'
  fi

  step 3 5 'Образы RemnaShop 1.2'
  (cd "$dir" && docker compose pull --quiet remnashop remnashop-telegram) || die 'Не удалось скачать образы RemnaShop.'
  for name in "$MV_VERSION" "$MV_VERSION-telegram"; do
    docker image inspect "ghcr.io/remnashop/remnashop:$name" >/dev/null 2>&1 || die "Нет образа RemnaShop $name: проверьте $dir/docker-compose.yml."
  done
  ok "Образы RemnaShop $MV_VERSION загружены"

  step 4 5 'Образы Clean Pay'
  cp_ensure_disk_space "$(cp_env CLEAN_PAY_IMAGE clean-pay-prod-app:local)"
  sh "$DEPLOY_SCRIPT" build || die 'Сборка не удалась. Работающая версия не затронута.'

  step 5 5 'Проверка базы'
  mv_check_loop
  mv_set PREPARED 1
  ok 'Всё готово к переезду.'
  note 'Дальше — «Начать или продолжить переезд». Магазин и сайт остановятся примерно на 5–15 минут:'
  note 'предупредите клиентов и выберите тихое время. До открытия сайта всё можно вернуть одним пунктом меню.'
}

# ─── 2. Проверка базы ───────────────────────────────────────────────────────

mv_explain_codes() {
  cat <<'EOF'
    undelivered_payment   деньги получены, подписка не выдана: выдайте её или верните деньги
    unsettled_operation   результат операции неизвестен: сверьте с кабинетом платёжной системы
    open_order            неоплаченный заказ моложе суток: подождите или отмените
    owed_reward           награда за приглашение не начислена: начислите в старом магазине
    shared_mailbox        один почтовый ящик у двух клиентов: оставьте адрес у одного
    unusable_email        панель не принимает адрес клиента: исправьте его в старом магазине
    gift_without_plan     подарок без данных о тарифе: замените обычным промокодом
    long_referral_code    код приглашения длиннее 16 символов: будет перевыпущен
EOF
}

mv_check_loop() {
  local accept
  while ! mv_script check; do
    say ''
    warn 'База пока не готова. Записи, которые нужно разобрать, перечислены выше; что они значат:'
    mv_explain_codes
    say ''
    note 'Лучше исправить причину в старом магазине и повторить проверку. Разобранные записи можно пропустить:'
    note 'перечислите через запятую код целиком (open_order) или с номером записи (undelivered_payment:9022).'
    accept=$(ask_value 'Что пропустить (Enter — остановиться)' '')
    accept=$(printf '%s' "$accept" | tr -d '[:space:]')
    [ -n "$accept" ] || die 'Проверка остановлена. Ничего не изменено, магазин работает.'
    printf '%s' "$accept" | grep -E '^[a-z_]+(:[0-9]+)?(,[a-z_]+(:[0-9]+)?)*$' >/dev/null || { warn 'Не понял список.'; continue; }
    if printf '%s' "$accept" | grep -E 'undelivered_payment|unsettled_operation|owed_reward|gift_without_plan' >/dev/null; then
      warn 'В списке есть деньги клиентов. Пропускайте, только если каждая запись сверена с платёжной системой.'
      type_to_confirm СВЕРЕНО || continue
    fi
    mv_set ACCEPT "$(printf '%s' "$(mv_get ACCEPT)${accept:+,$accept}" | sed 's/^,//' | tr ',' '\n' | sort -u | paste -sd, -)"
  done
}

mv_check() {
  title 'Проверка базы перед переездом' 'Работает с временной копией; магазин не останавливается'
  mv_require_fork
  [ -z "$(mv_get ACCEPT)" ] || { note "Пропускаются записи: $(mv_get ACCEPT)"; ! ask_yes_no 'Забыть этот список и проверить заново?' no || mv_set ACCEPT ''; }
  mv_check_loop
}

# ─── 3. Переезд ─────────────────────────────────────────────────────────────

mv_step_stop() {
  cp_check_operation_lock
  sh "$DEPLOY_SCRIPT" down
  # Both versions use the same container names, so stopping is not enough. Volumes stay.
  rs_compose rm --stop --force "$(rs_service_of "$RS_API" remnashop)" \
    "$(rs_service_of "$RS_WORKER" remnashop-taskiq-worker)" "$(rs_service_of "$RS_SCHEDULER" remnashop-taskiq-scheduler)"
  # Every later payment can only be the new shop's.
  mv_set STOPPED_AT "$(date -u '+%Y-%m-%d %H:%M:%S+00')"
  local name
  for name in "$RS_API" "$RS_WORKER" "$RS_SCHEDULER"; do
    ! container_exists "$name" || die "Контейнер прежнего магазина $name не убран."
  done
  for name in "$RS_DB" remnashop-redis; do
    container_exists "$name" || continue
    docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$name" | grep -w remnawave-network >/dev/null \
      || docker network connect --alias "$name" remnawave-network "$name"
  done
  ok 'Сайт и прежний магазин остановлены, их база и Redis работают'
}

mv_step_panel() {
  local version
  mv_panel upgrade PANEL_SSH 'Панель Remnawave' || die 'Панель не обновлена. Исправьте причину и продолжите переезд или откатите его.'
  version=$(mv_script panel || true)
  case "$version" in
    3.*) ok "Новый магазин видит панель $version" ;;
    '') die 'Новый магазин не может обратиться к панели: проверьте REMNAWAVE_HOST и REMNAWAVE_TOKEN в его .env.' ;;
    *) die "Новый магазин видит панель $version, а нужна 3.x." ;;
  esac
  if mv_mini_app_local || [ "$(mv_get MINI_APP)" = yes ] \
    || { [ "$(mv_get MINI_APP)" != no ] && ask_yes_no 'Пользуетесь мини-приложением remnawave-telegram-sub-mini-app на другом сервере?' no; }; then
    mv_set MINI_APP yes
    mv_panel mini-app MINI_APP_SSH 'Мини-приложение' \
      || warn "Мини-приложение не обновлено. Обновите его до $MV_MINI_APP_VERSION: прежнее не покажет подписку на панели 3.x."
  else mv_set MINI_APP no
  fi
}

mv_step_data() {
  local redis
  if mv_target_exists; then
    [ "$(mv_get DATA_STARTED)" = 1 ] || die 'База remnashop_v1 уже есть, и создало её не меню. Разберитесь, что в ней, и удалите сами, если она не нужна.'
    warn 'База remnashop_v1 осталась от прошлой попытки. Меню сохранит её копию, удалит и соберёт заново из старой базы.'
    type_to_confirm ЗАНОВО || die 'Перенос отложен. Старая база не изменена.'
    # After a rollback it may hold payments that exist nowhere else.
    mkdir -p "$(mv_work)/database"
    dump_database "$RS_DB" "$(mv_work)/database/remnashop_v1-previous-$(date +%Y%m%d-%H%M%S).dump" remnashop_v1 \
      || die 'Не удалось сохранить копию прошлой попытки. Ничего не удалено.'
    db_query "$RS_DB" 'DROP DATABASE remnashop_v1' postgres
  fi
  mv_set DATA_STARTED 1
  # Leftovers of an earlier attempt; the old shop keeps its own number.
  redis=$(env_get "$(mv_v1_dir)/.env" REDIS_NAME 1)
  if container_running remnashop-redis; then
    # shellcheck disable=SC2016 # expanded inside the container
    docker exec remnashop-redis sh -c 'exec valkey-cli ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD"} --no-auth-warning -n "$1" flushdb' sh "$redis" >/dev/null \
      || warn 'Не удалось очистить номер Redis нового магазина.'
  fi
  # RemnaShop's own "next steps" are for a move by hand: here the menu does them.
  mv_script run 2>&1 | tee "$(mv_work)/move.log" | sed '/^Next steps:/,/Delete old-version data/d' || die 'Данные не перенесены. Старая база не изменена. Причина — выше; исправьте её и продолжите или откатите переезд.'
  # Never worth stopping the move: a customer can turn notifications on again.
  if { grep -E '^WEB_PUSH_VAPID_(PUBLIC_KEY|PRIVATE_KEY|SUBJECT)=' "$REMNASHOP_DIR/.env" || true; } | mv_script push 2>&1 \
    | tee -a "$(mv_work)/move.log" | sed -n 's/^push keys: .*devices carried: \([0-9]*\), left: \([0-9]*\)$/    Push в браузере: перенесено устройств \1, не перенесено \2/p'; then ok 'Push-уведомления включены в новом магазине'
  else warn 'Push-уведомления не перенеслись. Клиенты смогут включить их, когда вы создадите ключи в панели магазина.'; fi
}

mv_step_emails() {
  (cd "$ROOT_DIR/deploy/prod" && docker compose up -d --wait postgres) || die 'База Clean Pay не запустилась.'
  mv_script emails || die 'Не удалось сверить адреса клиентов.'
  note 'filled — клиенту записан e-mail, который он подтвердил в Clean Pay.'
  note 'another e-mail — в магазине другой адрес: код для входа придёт на него. mailbox belongs — адрес занят другим клиентом.'
}

# The owner's password lives only in this process.
# What the fork kept in its database and environment, and 1.2 keeps in its dashboard.
mv_old_shop() {
  local zone
  grep -E '^BOT_SUPPORT_USERNAME=' "$REMNASHOP_DIR/.env" || true
  printf 'OLD_SHOP=%s\n' "$(db_query "$RS_DB" "SELECT jsonb_build_object('menu', menu, 'backup', backup) FROM settings LIMIT 1" 2>/dev/null || true)"
  # The shop's days are counted in this zone; UTC is what 1.2 starts with.
  zone=$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || true)
  printf 'SHOP_TIMEZONE=%s\n' "$zone"
}

mv_step_shop() {
  local login password again parts='' answer
  mv_v1_compose up -d --no-deps remnashop remnashop-telegram remnashop-worker remnashop-scheduler || die 'Новый магазин не запустился.'
  mv_wait_healthy remnashop remnashop-telegram || { docker logs --tail 40 remnashop 2>&1 | sed 's/^/    /' || true; die 'Новый магазин не стал healthy.'; }
  ok "RemnaShop $MV_VERSION работает"

  say ''
  say '  Владелец магазина. С этим логином входят в панель управления новым магазином.'
  note 'Пароль — не короче 24 символов, с заглавной и строчной буквой и цифрой. Сохраните его в менеджере паролей.'
  while :; do
    answer=''
    login=$(ask_value 'Логин владельца' "$(mv_get OWNER_LOGIN)")
    password=$(ask_secret 'Пароль')
    if [ "$(mv_get OWNER)" != 1 ]; then
      again=$(ask_secret 'Пароль ещё раз')
      if [ -n "$login" ] && [ "$password" = "$again" ] \
        && answer=$(printf '%s\n%s\n%s\n' "$login" "$password" "$again" | mv_script owner 2>&1); then
        mv_set OWNER 1; mv_set OWNER_LOGIN "$login"; ok 'Владелец зарегистрирован'
      elif printf '%s' "${answer:-}" | grep 'already registered' >/dev/null; then
        mv_set OWNER 1; note 'Владелец уже зарегистрирован — введите его логин и пароль.'; continue
      else
        warn "Не принято: $(printf '%s' "${answer:-логин пустой или пароли не совпали}" | grep -vE 'level=|WARN|the owner was not registered' | tail -n 1)"
        ask_yes_no 'Попробовать ещё раз?' yes || die 'Владелец не зарегистрирован. Регистрация закрыта снаружи; продолжите переезд, когда будете готовы.'
        continue
      fi
    fi
    say ''
    say '  Настройки, которые в новом магазине хранятся в его панели, меню может перенести само.'
    note 'Контакт поддержки, часовой пояс, ежедневная копия и кнопки меню бота переносятся без вопросов.'
    parts=shop
    ! ask_yes_no 'Перенести почтовый сервер и отправить проверочное письмо?' yes || parts="$parts,mail"
    [ -z "$(cp_env TURNSTILE_SITE_KEY)" ] || ! ask_yes_no 'Перенести капчу Cloudflare Turnstile?' yes || parts="$parts,captcha"
    note 'Бот может работать только с одним магазином: после переноса токена он перейдёт к новому. Откат вернёт его.'
    if ask_yes_no 'Перенести токен бота?' yes; then parts="$parts,bot"; mv_set BOT 1; fi
    case "$parts" in *mail*|*bot*) ;; *) note 'Введите почту и токен бота в панели магазина: без них клиентам нечем войти.' ;; esac
    if { printf '%s\n%s\n%s\n' "$login" "$password" "$parts"
      grep -E '^(BULK_)?EMAIL_[A-Z_]+=|^BOT_TOKEN=' "$REMNASHOP_DIR/.env" || true
      mv_old_shop
      printf 'TURNSTILE_SITE_KEY=%s\nTURNSTILE_SECRET_KEY=%s\n' "$(cp_env TURNSTILE_SITE_KEY)" "$(cp_env TURNSTILE_SECRET_KEY)"
    } | mv_script settings 2>&1 | grep -v 'level=' | sed 's/^/    /'; then ok 'Настройки перенесены'; return 0; fi
    warn 'Перенеслось не всё (строки failed выше). Остальное можно ввести в панели магазина.'
    ask_yes_no 'Повторить?' no || return 0
  done
}

mv_step_site() {
  set_cp_env CLEAN_PAY_V1_API_ORIGIN "https://$(mv_domain)"
  set_cp_env CLEAN_PAY_V1_PROXY_SECRET "$(env_get "$(mv_v1_dir)/.env" CABINET_PROXY_SECRET)"
  set_cp_env CLEAN_PAY_REMNASHOP_API v1
  sh "$DEPLOY_SCRIPT" up || die "Clean Pay не запустился (причина выше). Если не готов remnashop — введите почту или токен бота в панели https://$(mv_domain) и продолжите переезд."
}

mv_run() {
  local stage
  stage=$(mv_stage)
  title 'Переезд на RemnaShop 1.2' "Пройдено шагов: $stage из $MV_STEPS"
  cp_installed || die 'Clean Pay не установлен: переезжать нечему.'
  need_docker
  [ "$stage" -lt "$MV_STEPS" ] || { ok 'Переезд уже завершён.'; mv_checklist; return 0; }
  [ "$(mv_get PREPARED)" = 1 ] || die 'Сначала выберите «Подготовить переезд».'
  [ -f "$(mv_v1_dir)/.env" ] || die "Не найден $(mv_v1_dir)/.env — повторите подготовку."
  if [ "$stage" -eq 0 ]; then
    mv_require_fork
    ! mv_target_exists || [ "$(mv_get DATA_STARTED)" = 1 ] \
      || die 'База remnashop_v1 уже есть, и создало её не меню. Разберитесь, что в ней, и удалите сами, если она не нужна.'
    warn 'Сайт, магазин и бот остановятся примерно на 5–15 минут. Действующие VPN-подписки клиентов продолжат работать.'
    note 'Старая база только читается. Панель сохраняется перед обновлением. При остановке на любом шаге: продолжить или откатить.'
    type_to_confirm ПЕРЕЕХАТЬ || { note 'Отменено, ничего не изменено.'; return 0; }
    step 1 "$MV_STEPS" 'Резервная копия'
    require_backup before-remnashop-move
    mv_done 1
  fi
  if [ "$(mv_stage)" -lt 2 ]; then step 2 "$MV_STEPS" 'Остановка сайта и прежнего магазина'; mv_step_stop; mv_done 2; fi
  if [ "$(mv_stage)" -lt 3 ]; then step 3 "$MV_STEPS" "Панель Remnawave $MV_PANEL_VERSION"; mv_set PANEL_STARTED 1; mv_step_panel; mv_done 3; fi
  if [ "$(mv_stage)" -lt 4 ]; then step 4 "$MV_STEPS" 'Перенос данных'; mv_step_data; mv_done 4; fi
  if [ "$(mv_stage)" -lt 5 ]; then step 5 "$MV_STEPS" 'Адреса клиентов'; mv_step_emails; mv_done 5; fi
  if [ "$(mv_stage)" -lt 6 ]; then step 6 "$MV_STEPS" 'Reverse proxy'; mv_proxy_forward; mv_done 6; fi
  if [ "$(mv_stage)" -lt 7 ]; then step 7 "$MV_STEPS" 'Новый магазин, владелец и настройки'; mv_step_shop; mv_done 7; fi
  step 8 "$MV_STEPS" 'Clean Pay'
  mv_step_site
  mv_done 8
  load_settings
  ( backup_create after-remnashop-move ) || warn 'Копия после переезда не создана: сделайте её пунктом «Создать полную резервную копию».'
  mv_checklist
}

mv_checklist() {
  cat <<EOF

  ${C_BOLD}Проверьте сами, пока клиентов ещё нет:${C_RESET}
    1. Вход на $(cp_env APP_URL) по e-mail и через Telegram; срок и тариф прежние.
    2. Прежняя ссылка подписки работает в приложении.
    3. Оплата самого дешёвого тарифа продлевает срок.
    4. Бот отвечает.
    5. В панели https://$(mv_domain): платёжные системы включены там, где нужно (в том числе для бота).
    6. Там же внесите документы, если клиенты должны принимать правила: ссылка на них из форка не переносится.
    7. Копии базы новый магазин хранит на этом сервере, в Telegram он их не отправляет. Для копий вне сервера настройте S3.
  Если что-то не так — «Откатить переезд» вернёт всё как было. После первых новых оплат откат их потеряет.
EOF
}

# ─── 4. Откат ───────────────────────────────────────────────────────────────

mv_new_payments() {
  local since
  since=$(mv_get STOPPED_AT)
  { [ -n "$since" ] && mv_target_exists; } || { printf 0; return 0; }
  db_query "$RS_DB" "SELECT count(*) FROM transactions WHERE created_at > '$since' AND status::text = 'PAID'" remnashop_v1 2>/dev/null || printf '?'
}

mv_reset_webhook() {
  local env="$REMNASHOP_DIR/.env"
  # Otherwise the old shop believes the bot is already its own and stays silent.
  if grep '^BOT_RESET_WEBHOOK=' "$env" >/dev/null; then sed -i 's/^BOT_RESET_WEBHOOK=.*/BOT_RESET_WEBHOOK=true/' "$env"
  else printf '\nBOT_RESET_WEBHOOK=true\n' >> "$env"
  fi
}

mv_rollback() {
  local stage payments
  stage=$(mv_stage)
  title 'Откат переезда' 'Прежний магазин, панель 2.x и Clean Pay — как до начала'
  [ "$stage" -ge 1 ] || { ok 'Переезд через меню не начинался: откатывать нечего.'; return 0; }
  need_docker
  # RemnaShop's cabinet cannot work with the old shop.
  if declare -F cab_current >/dev/null && [ "$(cab_current)" = remnashop ]; then
    die 'Клиенты видят кабинет RemnaShop. Сначала верните кабинет Clean Pay (пункт 20), затем повторите откат.'
  fi
  payments=$(mv_new_payments)
  if [ "$payments" != 0 ]; then
    warn "Оплат в новом магазине: $payments. При откате они и новые клиенты ПРОПАДУТ из магазина и панели."
    note 'База нового магазина останется под именем remnashop_v1: выпишите эти оплаты и верните деньги или выдайте подписки вручную.'
    type_to_confirm ПОТЕРЯТЬ || { note 'Откат отменён, ничего не изменено.'; return 0; }
  fi
  warn 'Сайт и магазин будут недоступны несколько минут.'
  type_to_confirm ОТКАТИТЬ || { note 'Откат отменён, ничего не изменено.'; return 0; }
  journal remnashop-move "rollback from step $stage"

  step 1 5 'Остановка нового'
  cp_check_operation_lock
  sh "$DEPLOY_SCRIPT" down
  # Before the old shop is back these names can only belong to the new one.
  if [ "$(mv_get ROLLED_SHOP)" != 1 ] && [ -f "$(mv_v1_dir)/docker-compose.yml" ]; then
    mv_v1_compose rm --stop --force remnashop remnashop-telegram remnashop-worker remnashop-scheduler
  fi

  step 2 5 'Панель Remnawave'
  if [ "$(mv_get PANEL_STARTED)" = 1 ]; then
    mv_panel rollback PANEL_SSH 'Панель Remnawave' || die 'Панель не возвращена. Исправьте причину и повторите откат.'
    if [ "$(mv_get MINI_APP)" = yes ]; then mv_panel mini-app-rollback MINI_APP_SSH 'Мини-приложение' || warn 'Верните прежнюю версию мини-приложения сами.'; fi
  else note 'Панель не менялась'
  fi

  step 3 5 'Reverse proxy'
  mv_proxy_back

  step 4 5 'Прежний магазин'
  [ "$(mv_get BOT)" != 1 ] || mv_reset_webhook
  rs_secure_env
  mv_set ROLLED_SHOP 1
  rs_compose up -d || die 'Прежний магазин не запустился.'
  # The fork's names again, whatever Clean Pay's .env says at this moment.
  RS_WORKER=$(cp_env REMNASHOP_WORKER_CONTAINER remnashop-taskiq-worker); RS_SCHEDULER=$(cp_env REMNASHOP_SCHEDULER_CONTAINER remnashop-taskiq-scheduler)
  rs_wait_healthy || die 'Прежний магазин не стал healthy. Посмотрите его логи и повторите откат.'

  step 5 5 'Clean Pay'
  set_cp_env CLEAN_PAY_REMNASHOP_API ''
  sh "$DEPLOY_SCRIPT" up || die 'Clean Pay не запустился. Исправьте причину и повторите откат.'
  if [ -d "$(mv_work)" ]; then mv -- "$(mv_work)" "$(mv_work)-rolled-back-$(date +%Y%m%d-%H%M%S)"; fi
  journal remnashop-move 'rolled back'
  local dir data
  dir=$(mv_v1_dir); data=$(mv_get DATA_STARTED)
  rm -f -- "$MV_STATE"
  mv_set V1_DIR "$dir"
  [ -z "$data" ] || mv_set DATA_STARTED "$data"
  ok 'Всё возвращено: прежний магазин, панель и Clean Pay работают.'
  note 'База неудачного переезда осталась под именем remnashop_v1; следующая попытка предложит её пересобрать.'
}

mv_menu() {
  local choice stage
  while :; do
    load_settings
    stage=$(mv_stage)
    title 'Переезд на официальный RemnaShop 1.2' 'Клиенты, подписки, оплаты и тарифы переносятся; старая база не меняется'
    if [ "$stage" -ge "$MV_STEPS" ]; then ok 'Переезд завершён'
    elif [ "$stage" -gt 0 ]; then warn "Переезд начат: пройдено шагов $stage из $MV_STEPS. Продолжите его или откатите."
    elif [ "$(mv_get PREPARED)" = 1 ]; then ok 'Подготовка пройдена, можно начинать'
    elif rs_v1; then ok 'Clean Pay уже работает с RemnaShop 1.2 (переезд выполнен без меню)'
    else note 'Начните с подготовки: она ничего не останавливает.'
    fi
    say ''
    menu_item 1 'Подготовить переезд (сайт работает)'
    menu_item 2 'Проверить базу ещё раз (сайт работает)'
    menu_item 3 'Начать или продолжить переезд' 'копия'
    menu_item 4 'Откатить переезд'
    menu_item 5 'Что проверить после переезда'
    printf '\n'
    menu_item 0 'Назад'
    choice=$(ask_value 'Выберите' 0)
    case "$choice" in
      1) run_action mv_prepare ;;
      2) run_action mv_check ;;
      3) run_action mv_run ;;
      4) run_action mv_rollback ;;
      5) run_view mv_checklist ;;
      *) return 0 ;;
    esac
    pause
  done
}
