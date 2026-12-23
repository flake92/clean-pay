#!/usr/bin/env bash
# The choice of the customer cabinet as an item of menu.sh, which sources this file:
# Clean Pay or RemnaShop's own. Both run side by side against the same shop; only what
# the domain opens changes, in one marked place of the Caddyfile. The place keeps the
# owner's lines, so the way back needs no saved copy and no other edit is lost.

# menu.sh owns the shared variables and calls these functions by name.
# shellcheck disable=SC2154,SC2317,SC2329

CAB_CONTAINER=remnashop-cabinet
CAB_IMAGE=ghcr.io/remnashop/remnashop-cabinet
CAB_BEGIN='# >>> menu.sh: RemnaShop cabinet, switched in menu item 20, do not edit'
CAB_END='# <<< menu.sh: RemnaShop cabinet'
CAB_NOTE='# Written by menu.sh of Clean Pay, item 20.'

cab_domain() { printf '%s' "$(cp_env APP_URL)" | sed -E 's#^https?://##; s#[/:].*$##'; }
cab_dir() { printf '%s/remnashop-cabinet' "$(dirname -- "$RS_V1_DIR")"; }
cab_version_of() { container_field "$1" '{{.Config.Image}}' | sed -n 's/.*:\(v[0-9][0-9.]*\)\(@.*\)\{0,1\}$/\1/p'; }

# Prints remnashop or clean-pay: what the Caddyfile says, not what somebody remembers.
cab_current() {
  local file
  file=$(detect_caddyfile)
  if [ -n "$file" ] && grep -F -- "$CAB_BEGIN" "$file" >/dev/null 2>&1; then printf remnashop; else printf clean-pay; fi
}

cab_name() { if [ "$1" = remnashop ]; then printf 'RemnaShop'; else printf 'Clean Pay'; fi; }

# ─── Caddyfile ──────────────────────────────────────────────────────────────

# Prints the Caddyfile with RemnaShop's cabinet in place of Clean Pay on the given site.
# /api/health stays with Clean Pay: its installation and monitoring ask it at this address.
# Fails unless the site has exactly one plain "reverse_proxy <Clean Pay>".
cab_caddy_forward() { # Caddyfile, domain, Clean Pay container, port on the host
  awk -v domain="$2" -v app="$3" -v port="${4:-4000}" -v target="$CAB_CONTAINER:80" -v first="$CAB_BEGIN" -v last="$CAB_END" '
    function count(text, what) { return gsub(what, "", text) }
    function own(line, parts, n, i, name) {
      sub(/\{[ \t]*$/, "", line); n = split(line, parts, /[ \t,]+/)
      for (i = 1; i <= n; i++) { name = parts[i]; sub(/^https?:\/\//, "", name); sub(/:[0-9]+$/, "", name); if (name == domain) return 1 }
      return 0
    }
    function ours(upstream, parts, n) {
      sub(/^http:\/\//, "", upstream); n = split(upstream, parts, ":")
      if (n != 2) return 0
      if (parts[1] == "clean-pay" || parts[1] == app) return parts[2] == "4000"
      return parts[2] == port && parts[1] ~ /^(localhost|127\.0\.0\.1|host\.docker\.internal|172\.[0-9]+\.[0-9]+\.[0-9]+)$/
    }
    function put(text) { print pad text }
    function flush(  i, line) {
      found++
      match(kept[1], /^[ \t]*/); pad = substr(kept[1], 1, RLENGTH)
      put(first)
      for (i = 1; i <= size; i++) print pad "#was " kept[i]
      put("redir /cabinet /?{query} 302"); put("redir /cabinet/* /?{query} 302")
      put("redir /register /login?{query} 302"); put("redir /register/* /login 302")
      put("redir /verify-email /login 302"); put("redir /passkey/* /login 302")
      put("redir /install / 302"); put("redir /extend / 302"); put("redir /offline / 302"); put("redir /auth/telegram/* / 302"); put("redir /auth/session/* / 302")
      put("redir /tariffs /purchase?{query} 302"); put("redir /gift /purchase 302"); put("redir /gift/* /purchase 302")
      put("redir /referral /invite 302"); put("redir /support /profile?support=1 302")
      put("redir /link-account /profile 302"); put("redir /notifications /profile 302")
      put("@menu_payment path /payment /payment/pending /payment/success /payment/fail")
      put("redir @menu_payment /profile/payments 302")
      put("@menu_invite {"); put("  path_regexp menu_invite ^/invite/([A-Za-z0-9_-]+)$"); put("  not path /invite/friends"); put("}")
      put("redir @menu_invite /?ref={re.menu_invite.1} 302")
      put("@menu_ad path_regexp menu_ad ^/auth/v1/ad/([A-Za-z0-9_-]+)$")
      put("redir @menu_ad /?ad={re.menu_ad.1} 302")
      put("handle /api/health* {")
      for (i = 1; i <= size; i++) print "  " kept[i]
      put("}")
      line = kept[1]; sub(/reverse_proxy[ \t]+[^ \t{]+/, "reverse_proxy " target, line); print line
      for (i = 2; i <= size; i++) print kept[i]
      put(last)
      size = 0
    }
    {
      text = $0; sub(/(^|[ \t])#.*/, "", text)
      if (index($0, first)) bad = 1
      if (depth == 0 && text ~ /[^ \t{].*\{[ \t]*$/ && text !~ /^[ \t]*\(/) mine = own(text)
      before = depth; depth += count(text, "[{]") - count(text, "[}]")
      if (size) { kept[++size] = $0; if (depth == level) flush(); next }
      n = split(text, word, /[ \t]+/); at = (word[1] == "") ? 2 : 1
      if (before > 0 && mine && word[at] == "reverse_proxy") {
        many = 0; for (i = at + 1; i <= n; i++) if (word[i] != "" && word[i] != "{") many++
        if (ours(word[at + 1]) && many == 1) { kept[size = 1] = $0; level = before; if (depth == level) flush(); next }
        for (i = at + 1; i <= n; i++) if (ours(word[i])) bad = 1
      }
      if (depth == 0) mine = 0
      print
    }
    END { exit (found == 1 && !bad && !size && depth == 0) ? 0 : 3 }
  ' "$1"
}

# Prints the Caddyfile with the owner's own lines back.
cab_caddy_back() { # Caddyfile
  awk -v first="$CAB_BEGIN" -v last="$CAB_END" '
    index($0, first) { if (inside) bad = 1; inside = 1; found++; next }
    index($0, last) { if (!inside) bad = 1; inside = 0; next }
    inside { if (match($0, /^[ \t]*#was /)) { print substr($0, RLENGTH + 1); kept++ }; next }
    { print }
    END { exit (found == 1 && kept && !inside && !bad) ? 0 : 3 }
  ' "$1"
}

cab_caddy_reload() { # container
  docker exec "$1" caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>&1 </dev/null \
    && docker exec "$1" caddy reload --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>&1 </dev/null
}

# ─── Кабинет RemnaShop ──────────────────────────────────────────────────────

# Starts the cabinet of the running shop's version and waits until it answers with the shop behind it.
# It publishes no port: only the reverse proxy on the shop's network may reach it.
cab_start() { # Caddy container
  local dir version secret network owner i
  dir=$(cab_dir)
  version=$(cab_version_of "$RS_API")
  [ -n "$version" ] || die "Не удалось узнать версию RemnaShop: в имени образа $RS_API нет номера вида v1.2.1. Закрепите версию в $RS_V1_DIR/docker-compose.yml."
  secret=$(env_get "$RS_V1_DIR/.env" CABINET_PROXY_SECRET)
  printf '%s' "$secret" | grep -E '^[A-Za-z0-9_-]{16,}$' >/dev/null \
    || die "В $RS_V1_DIR/.env нет подходящего CABINET_PROXY_SECRET (латинские буквы, цифры, _ и -)."
  if container_exists "$CAB_CONTAINER"; then
    owner=$(container_field "$CAB_CONTAINER" '{{index .Config.Labels "com.docker.compose.project.working_dir"}}')
    [ "$owner" = "$dir" ] || die "Контейнер $CAB_CONTAINER уже запущен не этим меню (${owner:-без compose}). Уберите его сами и повторите."
  elif [ -f "$dir/docker-compose.yml" ] && ! grep -F -- "$CAB_NOTE" "$dir/docker-compose.yml" >/dev/null; then
    die "В $dir лежат чужие настройки. Уберите их и повторите."
  fi
  network=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{"\n"}}{{end}}' "$RS_API" | sed -n '1p')
  mkdir -p -- "$dir"
  chmod 700 "$dir"
  ( umask 077
    printf 'API_URL=http://%s:5000\nCABINET_PROXY_SECRET=%s\n' "$RS_API" "$secret" > "$dir/.env"
    cat > "$dir/docker-compose.yml" <<YAML
$CAB_NOTE
name: remnashop-cabinet
services:
  remnashop-cabinet:
    image: $CAB_IMAGE:$version
    container_name: $CAB_CONTAINER
    restart: unless-stopped
    env_file: .env
    mem_limit: 128m
    networks: [shop]
    logging:
      driver: json-file
      options: { max-size: 10m, max-file: "3" }
networks:
  shop:
    name: $network
    external: true
YAML
  )
  say "  Запускаю кабинет RemnaShop $version…"
  (cd "$dir" && docker compose up -d --quiet-pull) || die 'Кабинет RemnaShop не запустился. Клиенты по-прежнему видят прежний кабинет.'
  for i in $(seq 1 20); do
    if cab_answers "$1"; then ok "Кабинет RemnaShop $version отвечает и связан с магазином"; return 0; fi
    [ "$i" -lt 20 ] || break
    sleep 2
  done
  die "Caddy не получает ответа от кабинета RemnaShop. Проверьте: docker logs $CAB_CONTAINER; Caddy и магазин должны быть в одной сети Docker ($network)."
}

# The page itself, and the shop's answer through it.
cab_answers() { # Caddy container
  docker exec "$1" wget -q -T 5 -O - "http://$CAB_CONTAINER/login" 2>/dev/null </dev/null | grep -F telegram-launch.js >/dev/null \
    && docker exec "$1" wget -q -T 5 -O /dev/null "http://$CAB_CONTAINER/api/appearance/cabinet/manifest.webmanifest" 2>/dev/null </dev/null
}

# ─── Переключение ───────────────────────────────────────────────────────────

# Prints which cabinet the public address opens; "none" when this server cannot open it or gets an error.
cab_public() {
  local page
  page=$(curl -fsSL --max-time 10 "https://$(cab_domain)/login" 2>/dev/null) || { printf none; return; }
  if printf '%s' "$page" | grep -F telegram-launch.js >/dev/null; then printf remnashop; else printf clean-pay; fi
}

cab_public_is() { # cabinet
  local i
  for i in 1 2 3 4 5 6; do
    [ "$(cab_public)" != "$1" ] || return 0
    [ "$i" -lt 6 ] || break
    sleep 2
  done
  return 1
}

cab_apply() { # wanted cabinet, Caddyfile, its container, new content
  local wanted=$1 file=$2 container=$3 new=$4 copy reachable
  reachable=$(cab_public)
  copy="$BACKUP_DIR/cabinet/Caddyfile.$(date +%Y%m%d-%H%M%S)"
  { mkdir -p -- "$BACKUP_DIR/cabinet" && chmod 700 "$BACKUP_DIR/cabinet" && cp -p -- "$file" "$copy" && cmp -s -- "$file" "$copy"; } \
    || die "Не удалось сохранить копию $file. Ничего не изменено."
  # The same file is written over: Caddy's container holds it by its inode.
  if cat -- "$new" > "$file" && cab_caddy_reload "$container"; then
    if [ "$reachable" = none ]; then
      warn "Этот сервер не открывает https://$(cab_domain) сам, поэтому проверьте сайт с другого устройства."
      if ask_yes_no "Открывается кабинет $(cab_name "$wanted")?" no; then return 0; fi
    elif cab_public_is "$wanted"; then return 0
    fi
  fi
  cat -- "$copy" > "$file"
  if cab_caddy_reload "$container"; then
    err "Кабинет $(cab_name "$wanted") не открылся по адресу сайта. Прежний кабинет возвращён."
  else
    err "Кабинет не открылся, и Caddy не принял прежнюю настройку. Её копия: $copy"
  fi
  journal cabinet "switch to $wanted failed"
  return 1
}

cab_switch() { # remnashop | clean-pay
  local wanted=$1 file container new app
  title "Кабинет для клиентов: $(cab_name "$wanted")" 'Меняется только то, что открывает адрес сайта; магазин и базы не затрагиваются'
  need_docker
  have curl || die 'Не найден curl.'
  rs_v1 || die 'Выбор кабинета доступен после переезда на RemnaShop 1.2 (пункт 19).'
  file=$(detect_caddyfile); container=''
  [ -z "$file" ] || container=$(mv_caddy_container "$file")
  [ -n "$container" ] || die 'Caddy в Docker не найден. С другим reverse proxy переключите кабинет сами: docs/remnashop-cabinet.ru.md.'
  if [ "$(cab_current)" = "$wanted" ]; then
    # The same choice again brings the cabinet to the shop's version.
    [ "$wanted" != remnashop ] || cab_start "$container"
    # A connection lost halfway can leave the file written and Caddy not told.
    case "$(cab_public)" in
      "$wanted"|none) ;;
      *) { cab_caddy_reload "$container" && cab_public_is "$wanted"; } || die "В $file выбран кабинет $(cab_name "$wanted"), но сайт открывает другой. Проверьте: docker logs $container" ;;
    esac
    ok "Клиенты уже видят кабинет $(cab_name "$wanted")."
    return 0
  fi
  new=$(mktemp "${TMPDIR:-/tmp}/cabinet.XXXXXX")
  # shellcheck disable=SC2064 # the name is known now
  trap "rm -f -- '$new'" EXIT
  if [ "$wanted" = remnashop ]; then
    [ "$(env_get "$RS_V1_DIR/.env" CABINET_DOMAIN)" = "$(cab_domain)" ] \
      || die "В $RS_V1_DIR/.env должно быть CABINET_DOMAIN=$(cab_domain): магазин ставит этот адрес в письма и кнопки."
    cab_caddy_forward "$file" "$(cab_domain)" "$(cp_container app)" "$(cp_env CLEAN_PAY_PORT 4000)" > "$new" \
      || die "Не удалось понять, как в $file описан сайт $(cab_domain): нужна ровно одна строка reverse_proxy на Clean Pay. Ничего не изменено. Как сделать вручную: docs/remnashop-cabinet.ru.md."
    note 'Клиенты один раз войдут заново. Подписки, оплаты и push-уведомления остаются.'
    note 'Чата Chatwoot в кабинете RemnaShop нет: поддержка — по контактам из настроек магазина.'
  else
    cab_caddy_back "$file" > "$new" \
      || die "Отметки меню в $file изменены вручную. Верните в сайт $(cab_domain) строку reverse_proxy на Clean Pay сами. Ничего не изменено."
    app=$(cp_container app)
    container_running "$app" || die 'Clean Pay остановлен. Сначала запустите его: пункт 7.'
    note 'Клиенты один раз войдут заново, если давно не открывали кабинет Clean Pay.'
  fi
  ask_yes_no "Показать клиентам кабинет $(cab_name "$wanted")?" no || { note 'Отменено, клиенты видят прежний кабинет.'; return 0; }
  [ "$wanted" != remnashop ] || cab_start "$container"
  cab_apply "$wanted" "$file" "$container" "$new" || return 1
  journal cabinet "switched to $wanted"
  ok "Клиенты видят кабинет $(cab_name "$wanted"): https://$(cab_domain)"
}

# One line for the main screen, only when there is something to know.
cab_summary() {
  local shop cabinet
  [ "$(cab_current)" = remnashop ] || return 0
  shop=$(cab_version_of "$RS_API"); cabinet=$(cab_version_of "$CAB_CONTAINER")
  if ! container_running "$CAB_CONTAINER"; then
    printf '  %s %sRemnaShop не работает — пункт 20%s\n' "$(pad 'Кабинет' 11)" "$C_RED" "$C_RESET"
  elif [ "$shop" != "$cabinet" ]; then
    printf '  %s %sRemnaShop %s, а магазин %s — пункт 20 обновит кабинет%s\n' \
      "$(pad 'Кабинет' 11)" "$C_YELLOW" "${cabinet:-?}" "${shop:-?}" "$C_RESET"
  else
    printf '  %s RemnaShop %s\n' "$(pad 'Кабинет' 11)" "$cabinet"
  fi
}

cab_menu() {
  local choice
  while :; do
    load_settings
    title 'Кабинет для клиентов' 'Clean Pay или кабинет RemnaShop — по одному и тому же адресу'
    if rs_v1; then ok "Сейчас клиенты видят: $(cab_name "$(cab_current)")"
    else note 'Доступно после переезда на RemnaShop 1.2 (пункт 19).'
    fi
    say ''
    menu_item 1 'Показывать кабинет Clean Pay'
    menu_item 2 'Показывать кабинет RemnaShop (или обновить его)'
    printf '\n'
    menu_item 0 'Назад'
    choice=$(ask_value 'Выберите' 0)
    case "$choice" in
      1) run_action cab_switch clean-pay ;;
      2) run_action cab_switch remnashop ;;
      *) return 0 ;;
    esac
    pause
  done
}
