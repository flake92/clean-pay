import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { posixShell, shellFunctionFrom, shellIntegrationTimeout, shellPath } from "../../helpers/posix-shell";

const menu = readFileSync("menu.sh", "utf8");
const readme = readFileSync("README.md", "utf8");

function functionBody(name: string): string {
  const start = menu.indexOf(`\n${name}() {\n`);
  expect(start, `${name} is defined`).toBeGreaterThan(-1);
  const end = menu.indexOf("\n}\n", start + 1);
  expect(end, `${name} is closed`).toBeGreaterThan(start);
  return menu.slice(start, end);
}

function expectBefore(body: string, first: string, second: string) {
  const firstIndex = body.indexOf(first);
  const secondIndex = body.indexOf(second);
  expect(firstIndex, `${first} is present`).toBeGreaterThan(-1);
  expect(secondIndex, `${second} is present`).toBeGreaterThan(-1);
  expect(firstIndex, `${first} runs before ${second}`).toBeLessThan(secondIndex);
}

describe("operator menu", () => {
  it("runs as a private, fail-closed bash program", () => {
    expect(menu.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(menu).toContain("set -uo pipefail");
    expect(menu).toContain("umask 077");
    // The checkout is replaced during updates, so the menu re-executes from a copy.
    expect(menu).toContain('CLEAN_PAY_MENU_COPY=$menu_copy exec bash "$menu_copy"');
    expect(menu).toContain("( set -euo pipefail; \"$@\" )");
  });

  it("takes a verified full backup before every global action", () => {
    expectBefore(functionBody("cp_update"), "require_backup", 'checkout --quiet --detach "$target"');
    expectBefore(functionBody("cp_install"), "require_backup", 'sh "$DEPLOY_SCRIPT" configure');
    expectBefore(functionBody("rs_update"), "require_backup", 'mv -f -- "$RS_COMPOSE.new" "$RS_COMPOSE"');
    expectBefore(functionBody("rs_install"), "require_backup", "rs_build_image");

    const backup = functionBody("backup_create");
    expect(backup).toContain("verify_dump");
    expect(backup).toContain("SHA256SUMS");
    expect(functionBody("require_backup")).toContain("действие отменено, ничего не изменено");
  });

  it("delegates Clean Pay changes to the reviewed deploy.sh stages", () => {
    const update = functionBody("cp_update");
    expectBefore(update, 'sh "$DEPLOY_SCRIPT" build', "type_to_confirm ОБНОВИТЬ");
    expectBefore(update, "type_to_confirm ОБНОВИТЬ", 'sh "$DEPLOY_SCRIPT" install');
    expect(update).toContain("автоматический откат кода запрещён");
    // Release fields are written only through the reviewed credential-file guard.
    expect(functionBody("set_cp_env")).toContain("credential-env-set");
  });

  it("never closes a pipeline early under pipefail", () => {
    // `git log | head -n 15` failed real 0.2.3 → 0.4.0 updates with SIGPIPE
    // (exit 141): head exits first, the writer dies and pipefail aborts the
    // action. Readers must drain their input instead.
    expect(menu).not.toMatch(/\|\s*head\b/);
    expect(menu).not.toMatch(/\|\s*grep\s+-[A-Za-z]*q/);
    expect(functionBody("cp_update")).toContain(`| sed -n '1,15p'`);
  });

  it("prunes older release images only after a successful install", () => {
    const update = functionBody("cp_update");
    expectBefore(update, 'if sh "$DEPLOY_SCRIPT" install; then', "cp_prune_release_images");
    expectBefore(update, "cp_prune_release_images", "journal clean-pay-update-failed \"install");
    expect(update).toContain('cp_prune_release_images "$target" "${old_image##*:}"');
  });

  it.skipIf(!posixShell)(
    "keeps the new, previous, non-SHA and in-use images when pruning",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-prune-"));
      try {
        const sha = (digit: string) => digit.repeat(40);
        const images = [
          `app:${sha("a")}`, `app:${sha("b")}`, `app:${sha("c")}`, `app:${sha("d")}`, "app:local",
          `migration:${sha("a")}`, `migration:${sha("b")}`, `migration:${sha("c")}`,
        ];
        writeFileSync(join(dir, "images"), `${images.join("\n")}\n`);
        // Fake docker: lists images per repository, refuses to remove the in-use one.
        writeFileSync(join(dir, "docker"), [
          "#!/bin/sh",
          'if [ "$1 $2" = "image ls" ]; then grep "^$5:" "$DIR/images"; exit 0; fi',
          `if [ "$1 $2" = "image rm" ]; then [ "$3" = "app:${sha("d")}" ] && exit 1; echo "$3" >> "$DIR/removed"; exit 0; fi`,
          "exit 2",
          "",
        ].join("\n"), { mode: 0o755 });
        const result = spawnSync(
          posixShell!,
          [
            "-c",
            [
              'ok() { printf "%s\\n" "$*"; }',
              shellFunctionFrom(menu, "cp_prune_release_images"),
              'export PATH="$DIR:$PATH"',
              `cp_prune_release_images ${sha("a")} ${sha("b")} app migration`,
            ].join("\n"),
          ],
          { encoding: "utf8", env: { ...process.env, DIR: shellPath(dir) } },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(join(dir, "removed"), "utf8").trim().split("\n").sort())
          .toEqual([`app:${sha("c")}`, `migration:${sha("c")}`]);
        expect(result.stdout).toContain("Удалены образы старых версий: 2");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    shellIntegrationTimeout,
  );

  it("runs Remnashop migrations explicitly and keeps the previous image", () => {
    const update = functionBody("rs_update");
    expectBefore(update, "alembic_head", "require_backup");
    expectBefore(update, "rs_compose stop", "rs_compose run --rm --no-deps remnashop-migration");
    expect(update).toContain("rs_rollback");
    expect(update).toContain("Прежний образ сохранён");
  });

  it.skipIf(!posixShell)(
    "carries Remnashop health checks from the new release into an existing compose",
    () => {
      const block = (indent: string, kind: string, lines: string[]) =>
        [`${indent}healthcheck:`, `${indent}  test: ["CMD", "python", "-m", "src.infrastructure.healthcheck", "${kind}"]`,
          ...lines.map((line) => `${indent}  ${line}`)].join("\n");
      const current = [
        "services:",
        "  remnashop-db:",
        "    healthcheck:",
        '      test: ["CMD-SHELL", "pg_isready"]',
        "      interval: 3s",
        "  remnashop:",
        "    image: remnashop:clean-pay-prod-new",
        block("    ", "web", ["interval: 30s", "timeout: 10s", "retries: 3", "start_period: 1m"]),
        "    restart: always",
        "  remnashop-taskiq-worker:",
        block("    ", "taskiq", ["interval: 30s", "timeout: 10s", "retries: 3", "start_period: 3m"]),
        "  remnashop-taskiq-scheduler:",
        block("    ", "taskiq", ["interval: 30s", "timeout: 10s", "retries: 3", "start_period: 3m"]),
        "",
      ].join("\n");
      // the release template uses a different indentation and an extra comment line
      const template = [
        "services:",
        "  remnashop:",
        "      healthcheck:",
        '        test: ["CMD", "python", "-m", "src.infrastructure.healthcheck", "web"]',
        "        # Each probe is a new process",
        "        interval: 120s",
        "        timeout: 10s",
        "        retries: 3",
        "        start_period: 1m",
        "        start_interval: 10s",
        "  remnashop-taskiq-worker:",
        "      healthcheck:",
        '        test: ["CMD", "python", "-m", "src.infrastructure.healthcheck", "taskiq"]',
        "        interval: 300s",
        "        timeout: 10s",
        "        retries: 3",
        "        start_period: 3m",
        "        start_interval: 10s",
        "",
      ].join("\n");
      const dir = mkdtempSync(join(tmpdir(), "clean-pay-rs-hc-"));
      try {
        const write = (name: string, text: string) => {
          writeFileSync(join(dir, name), text);
          return shellPath(join(dir, name));
        };
        const run = (templateText: string, composeText: string, drop: string) => {
          const result = spawnSync(
            posixShell!,
            ["-c", `${shellFunctionFrom(menu, "rs_sync_healthchecks")}\nrs_sync_healthchecks "$T" "$C" "$D"`],
            {
              encoding: "utf8",
              env: { ...process.env, T: write("t.yml", templateText), C: write("c.yml", composeText), D: drop },
            },
          );
          expect(result.status, result.stderr).toBe(0);
          return result.stdout;
        };

        const updated = run(template, current, "0");
        expect(updated).toBe([
          "services:",
          "  remnashop-db:",
          "    healthcheck:",
          '      test: ["CMD-SHELL", "pg_isready"]',
          "      interval: 3s",
          "  remnashop:",
          "    image: remnashop:clean-pay-prod-new",
          block("    ", "web", ["interval: 120s", "timeout: 10s", "retries: 3", "start_period: 1m", "start_interval: 10s"]),
          "    restart: always",
          "  remnashop-taskiq-worker:",
          block("    ", "taskiq", ["interval: 300s", "timeout: 10s", "retries: 3", "start_period: 3m", "start_interval: 10s"]),
          "  remnashop-taskiq-scheduler:",
          block("    ", "taskiq", ["interval: 300s", "timeout: 10s", "retries: 3", "start_period: 3m", "start_interval: 10s"]),
          "",
        ].join("\n"));
        // idempotent on an already updated compose
        expect(run(template, updated, "0")).toBe(updated);
        // Docker Engine < 25 does not know start_interval
        expect(run(template, current, "1")).not.toContain("start_interval");
        expect(run(template, current, "1")).toContain("interval: 300s");
        // releases without these health checks leave compose untouched
        expect(run("services:\n  remnashop:\n    image: x\n", current, "0")).toBe(current);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    shellIntegrationTimeout,
  );

  it("syncs Remnashop health checks inside the guarded compose switch", () => {
    const update = functionBody("rs_update");
    expectBefore(update, "require_backup", "rs_sync_healthchecks");
    expectBefore(update, "rs_sync_healthchecks \"$hc_template\"", "if ! rs_compose config --quiet; then cp -p");
    expect(update).toContain('git --git-dir="$REMNASHOP_SOURCES" show "$target:docker-compose.prod.internal.yml"');
  });

  it("moves an upstream Remnashop compose to this build without touching it before the backup", () => {
    const update = functionBody("rs_update");
    // the layout is decided from the existing compose before anything else
    expectBefore(update, "rs_has_service remnashop-migration || layout=upstream", "step 1 6");
    // new compose and .env are written to side files and validated while the old stack runs
    expectBefore(update, "require_backup", 'rs_adopt_files "$target" "$image" "$RS_COMPOSE.new"');
    expectBefore(update, 'rs_adopt_files "$target" "$image" "$RS_COMPOSE.new"', '--env-file "$REMNASHOP_DIR/.env.new" config --quiet');
    expectBefore(update, '--env-file "$REMNASHOP_DIR/.env.new" config --quiet', 'mv -f -- "$REMNASHOP_DIR/.env.new" "$REMNASHOP_DIR/.env"');
    expectBefore(update, 'mv -f -- "$RS_COMPOSE.new" "$RS_COMPOSE"', "rs_compose up -d --wait --wait-timeout 180 remnashop-db remnashop-redis");
    // the rollback restores the previous .env as well as the compose file
    expect(update).toContain('cp -p -- "$env_before" "$REMNASHOP_DIR/.env"');
    // a build compose without a migration service is refused before any service stops
    expectBefore(update, "миграции применить нечем", "rs_compose stop");

    const adopt = functionBody("rs_adopt_files");
    expect(adopt).toContain('cp -p -- "$REMNASHOP_DIR/.env" "$env_out"');
    for (const key of ["TASKIQ_DEPLOYMENT_ID", "REDIS_PASSWORD", "APP_JWT_SECRET", "APP_API_KEY", "APP_AUTH_SERVICE_KEY"]) {
      expect(adopt).toContain(key);
    }
    // existing values are kept: keys are generated only when missing or placeholders
    expect(adopt).toContain('rs_env_placeholder "$env_out"');
  });

  it("keeps the Remnashop .env private and shares the Clean Pay service key", () => {
    // the Clean Pay preflight accepts only a 700/750 directory and a 600/400 file
    const secure = functionBody("rs_secure_env");
    expect(secure).toContain("700|750) ;;");
    expect(secure).toContain('chmod 750 "$REMNASHOP_DIR"');
    expect(secure).toContain('chmod 600 "$REMNASHOP_DIR/.env"');
    expectBefore(functionBody("rs_install"), 'mkdir -p "$REMNASHOP_DIR"', 'chmod 750 "$REMNASHOP_DIR"');

    // Clean Pay is the source of the key; it must never reuse the admin key
    const sync = functionBody("rs_sync_auth_key");
    expect(sync).toContain("cp_env REMNASHOP_AUTH_SERVICE_KEY");
    expect(sync).toContain('rs_env_set "$rs_env" APP_AUTH_SERVICE_KEY "$cp_key"');
    expect(sync).toContain('[ "$cp_key" != "$api_key" ]');
    expectBefore(sync, "ask_yes_no", "rs_env_set");
    expectBefore(sync, "rs_env_set", "--force-recreate");
    expect(sync).not.toMatch(/(printf|say|note|ok|warn|err) [^\n]*\$(cp_key|rs_key|api_key)/);

    // both Clean Pay flows sync after the backup and before the compatibility check runs
    const update = functionBody("cp_update");
    expectBefore(update, "require_backup", "rs_sync_auth_key restart");
    expectBefore(update, "rs_sync_auth_key restart", 'sh "$DEPLOY_SCRIPT" install');
    const install = functionBody("cp_install");
    expectBefore(install, 'sh "$DEPLOY_SCRIPT" configure', "rs_sync_auth_key restart");
    expectBefore(install, "rs_sync_auth_key restart", 'sh "$DEPLOY_SCRIPT" install');
    // rs_update aligns the key right before it recreates API, worker and scheduler anyway
    expect(functionBody("rs_update")).toContain(
      'rs_sync_auth_key || true\n  rs_compose up -d --no-deps --force-recreate "$api_svc"',
    );

    expect(menu).toContain("remnashop-link) run_action rs_link ;;");
    expect(menu).toContain("11) run_action rs_link ;;");
  });

  it("does not wait forever for health checks the upstream compose does not have", () => {
    const wait = functionBody("rs_wait_healthy");
    expect(wait).toContain("'running/none '");
    expect(wait).toContain("RestartCount");
  });

  it("refuses Remnashop versions without the Clean Pay integration before building", () => {
    expectBefore(functionBody("rs_update"), 'rs_check_compatible "$target"', "rs_build_image");
    expectBefore(functionBody("rs_install"), 'rs_check_compatible "$target"', "rs_build_image");
    // the floor is the one deploy.sh enforces through the rollout preflight
    expect(functionBody("rs_check_compatible")).toContain("prepare-remnashop-rollout.sh");
    expect(functionBody("rs_check_compatible")).toContain("notification-preferences");
    // the fork only carries upstream tags, so the Remnashop prompts list branches only
    expect(menu).not.toContain('show_remote_refs "$REMNASHOP_SOURCES" origin\n');
    expect(menu.match(/show_remote_refs "\$REMNASHOP_SOURCES" origin branches/g)).toHaveLength(2);
  });

  it("updates Remnawave only within the required version after a full backup", () => {
    expect(menu).toContain("REMNAWAVE_MIN_VERSION=2.8.0");
    expect(menu).toContain("REMNANODE_MIN_VERSION=2.8.0");
    const update = functionBody("rw_update");
    // the pull happens while the panel works; the switch only after the backup and the typed word
    expectBefore(update, 'docker pull "$image"', "require_backup before-remnawave-update");
    expectBefore(update, 'version_ge "$target" "$REMNAWAVE_MIN_VERSION"', "require_backup before-remnawave-update");
    expectBefore(update, "require_backup before-remnawave-update", "type_to_confirm ОБНОВИТЬ");
    expectBefore(update, "type_to_confirm ОБНОВИТЬ", 'rw_compose up -d --no-deps --pull never "$service"');
    // any exit before the switch puts the tag back on the running image
    expectBefore(update, "trap \"docker tag $old_id $image", "require_backup before-remnawave-update");
    expectBefore(update, "trap - EXIT", 'rw_compose up -d --no-deps --pull never "$service"');
    expect(update).toContain("Смена мажорной версии");
    expect(update).toContain("rw_wait_healthy");
    // the backup covers the panel database when it runs on this server
    expect(functionBody("backup_create")).toContain('dump_database "$RW_DB" "$dir/remnawave.dump"');
  });

  it.skipIf(!posixShell)(
    "compares Remnawave versions numerically",
    () => {
      const check = (a: string, b: string) =>
        spawnSync(posixShell!, ["-c", `${shellFunctionFrom(menu, "version_ge")}\nversion_ge "$A" "$B"`], {
          env: { ...process.env, A: a, B: b },
        }).status;
      expect(check("2.8.0", "2.8.0")).toBe(0);
      expect(check("2.10.1", "2.8.0")).toBe(0);
      expect(check("2.7.12", "2.8.0")).toBe(1);
      expect(check("1.9.9", "2.8.0")).toBe(1);
    },
    shellIntegrationTimeout,
  );

  it("documents the Remnawave and remnanode requirement", () => {
    expect(readme).toContain("Remnawave **2.8.0** или новее");
    expect(readme).toContain("remnanode 2.8.0");
    expect(readme).toContain("Обновить Remnawave");
  });

  it("never runs destructive cleanup or restores data on its own", () => {
    expect(menu).not.toMatch(/down\s+-v/);
    expect(menu).not.toContain("system prune");
    expect(menu).not.toContain("volume rm");
    expect(menu).not.toMatch(/rm -rf -- "\$(?!\{staging:\?\})/);
    // Restore overwrites live data: the menu prints the commands instead of running them.
    const restore = functionBody("show_restore");
    expect(restore).toContain("Меню только показывает команды");
    expect(restore.replace(/cat <<EOF[\s\S]*?\nEOF/g, "")).not.toContain("pg_restore");
  });

  it("is documented for the owner", () => {
    expect(readme).toContain("## Меню управления");
    expect(readme).toContain("./menu.sh");
    expect(readme).toContain("./menu.sh backup nightly");
  });

  it("checks the operation lock and disk space before the backup", () => {
    const update = functionBody("cp_update");
    expectBefore(update, "cp_check_operation_lock", "require_backup");
    expectBefore(update, "cp_ensure_disk_space", "require_backup");
    expectBefore(update, "cp_refresh_local_origin", "show_remote_refs");
  });

  it("reports a refused install as untouched instead of a stopped site", () => {
    const update = functionBody("cp_update");
    expectBefore(update, "cp_runtime_untouched \"$old_image\"", "Приложение остановлено намеренно");
    expect(functionBody("cp_runtime_untouched")).toContain("{{.Config.Image}}");
  });

  it("backs up owner brand files and points edited public/ files to public/brand", () => {
    expect(functionBody("backup_create")).toContain('cp -pR -- "$ROOT_DIR/public/brand" "$dir/config/clean-pay/brand"');
    const update = functionBody("cp_update");
    expectBefore(update, "cp_brand_assets_hint", "обновление из «грязного» checkout запрещено");
    expect(functionBody("cp_brand_assets_hint")).toContain("NEXT_PUBLIC_BRAND_LOGO_URL=/brand/");
    expect(readme).toContain("## Свой бренд");
  });

  it("restarts into the updated menu after a Clean Pay update", () => {
    expect(functionBody("main_menu")).toContain('menu_reload_if_updated "$before"');
    const reload = functionBody("menu_reload_if_updated");
    expect(reload).toContain('[ "$now" != "$before" ] || return 0');
    expect(reload).toContain('exec env CLEAN_PAY_MENU_ROOT= CLEAN_PAY_MENU_COPY= bash "$ROOT_DIR/menu.sh"');
  });

  describe.skipIf(!posixShell)("update preflight helpers", () => {
    const stubs = [
      'say() { printf "%s\\n" "$*"; }',
      'ok() { printf "OK %s\\n" "$*"; }',
      'note() { printf "NOTE %s\\n" "$*"; }',
      'warn() { printf "WARN %s\\n" "$*"; }',
      'err() { printf "ERR %s\\n" "$*"; }',
      'die() { printf "DIE %s\\n" "$*"; exit 1; }',
      'journal() { :; }',
      'have() { return 1; }',
      'short() { printf "%s" "$(printf "%s" "$1" | cut -c1-7)"; }',
      'ask_yes_no() { return 0; }',
    ].join("\n");
    const run = (dir: string, script: string) => spawnSync(
      posixShell!,
      ["-c", script],
      { encoding: "utf8", env: { ...process.env, DIR: shellPath(dir) } },
    );

    it("recovers a stale lock with its own token and refuses a live one", () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-lock-"));
      try {
        const token = "a".repeat(64);
        const lock = (pid: number) => writeFileSync(
          join(dir, "lock"),
          JSON.stringify({ operation: "configure", pid, ownerPid: pid, helperPid: 1, startedAt: "2026-10-16T14:20:19.614Z", token }),
        );
        writeFileSync(join(dir, "tooling.sh"), 'printf "%s\\n" "$*" > "$DIR/release-args"; rm -f "$CLEAN_PAY_PRODUCTION_OPERATION_LOCK_PATH"\n');
        const script = (owner: string) => [
          stubs,
          shellFunctionFrom(menu, "lock_field"),
          shellFunctionFrom(menu, "cp_check_operation_lock"),
          'OPERATION_LOCK_FILE="$DIR/lock"; NODE_TOOLING_SCRIPT="$DIR/tooling.sh"; BACKUP_DIR="$DIR/backups"',
          owner,
          "cp_check_operation_lock",
        ].join("\n");

        lock(999_999);
        const stale = run(dir, script(""));
        expect(stale.status, stale.stdout + stale.stderr).toBe(0);
        expect(stale.stdout).toContain("«configure» от 2026-10-16T14:20:19.614Z");
        expect(readFileSync(join(dir, "release-args"), "utf8").trim()).toBe(`operation-lock release ${token}`);
        expect(spawnSync(posixShell!, ["-c", 'ls "$DIR/backups" | grep -c stale-operation-lock'], {
          encoding: "utf8", env: { ...process.env, DIR: shellPath(dir) },
        }).stdout.trim()).toBe("1");

        // A lock owned by a live process (this shell) is never touched.
        rmSync(join(dir, "release-args"), { force: true });
        writeFileSync(join(dir, "lock"), JSON.stringify({ operation: "install", ownerPid: 1, token }));
        const live = run(dir, script('OPERATION_LOCK_FILE="$DIR/lock"; sed -i "s/\\"ownerPid\\":1/\\"ownerPid\\":$$/" "$DIR/lock"'));
        expect(live.status).toBe(1);
        expect(live.stdout).toContain("ещё выполняется");
        expect(() => readFileSync(join(dir, "release-args"), "utf8")).toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, shellIntegrationTimeout);

    it("stops before the backup when the install would run out of disk", () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-disk-"));
      try {
        const script = (free: number) => [
          stubs,
          shellFunctionFrom(menu, "cp_ensure_disk_space"),
          "human_mb() { printf '%s MB' \"$1\"; }",
          `free_mb() { printf '%s' ${free}; }`,
          "cp_env() { [ \"$1\" = CLEAN_PAY_MIN_FREE_DISK_MB ] && printf 4096 || printf '%s' \"$2\"; }",
          "docker() { :; }",
          "cp_prune_release_images() { :; }",
          "CP_BUILD_SPACE_MB=1536",
          "cp_ensure_disk_space app:current",
        ].join("\n");
        const short = run(dir, script(5000));
        expect(short.status).toBe(1);
        expect(short.stdout).toContain("нужно ≥ 5632 MB");
        expect(short.stdout).toContain("ничего не изменено");
        const enough = run(dir, script(6000));
        expect(enough.status, enough.stdout).toBe(0);
        expect(enough.stdout).toContain("OK Свободно 6000 MB");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, shellIntegrationTimeout);

    it("frees disk space cheapest first and keeps the rollback images while the cache is enough", () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-disk-steps-"));
      try {
        // Free space after each step: nothing done, day-old cache, all cache, old images.
        const cleanup = (steps: [number, number, number, number]) => {
          const result = run(dir, [
            stubs,
            shellFunctionFrom(menu, "cp_ensure_disk_space"),
            "human_mb() { printf '%s MB' \"$1\"; }",
            'printf 0 > "$DIR/step"; : > "$DIR/calls"',
            `free_mb() { set -- ${steps.join(" ")}; shift "$(cat "$DIR/step")"; printf '%s' "$1"; }`,
            "cp_env() { [ \"$1\" = CLEAN_PAY_MIN_FREE_DISK_MB ] && printf 4096 || printf '%s' \"$2\"; }",
            'docker() { case "$*" in',
            '  "builder prune -af --filter until=24h") printf 1 > "$DIR/step"; echo old-cache >> "$DIR/calls" ;;',
            '  "builder prune -af") printf 2 > "$DIR/step"; echo all-cache >> "$DIR/calls" ;;',
            "esac; }",
            'cp_prune_release_images() { printf 3 > "$DIR/step"; echo "images keep $1" >> "$DIR/calls"; }',
            "CP_BUILD_SPACE_MB=1536",
            "cp_ensure_disk_space app:current",
          ].join("\n"));
          return { status: result.status, calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean) };
        };

        expect(cleanup([6000, 6000, 6000, 6000])).toEqual({ status: 0, calls: [] });
        expect(cleanup([5000, 6000, 6000, 6000])).toEqual({ status: 0, calls: ["old-cache"] });
        expect(cleanup([5000, 5000, 6000, 6000])).toEqual({ status: 0, calls: ["old-cache", "all-cache"] });
        expect(cleanup([5000, 5000, 5000, 6000]))
          .toEqual({ status: 0, calls: ["old-cache", "all-cache", "images keep current"] });
        expect(cleanup([5000, 5000, 5000, 5000]).status).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, shellIntegrationTimeout);

    it("shows release versions and refreshes a local mirror origin", () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-mirror-"));
      try {
        const git = (args: string) => spawnSync(posixShell!, ["-c", `cd "$DIR" && ${args}`], {
          encoding: "utf8", env: { ...process.env, DIR: shellPath(dir), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
        });
        const setup = git([
          "git init -q upstream-work && cd upstream-work",
          "printf '{\\n  \"name\": \"x\",\\n  \"version\": \"0.4.1\",\\n}\\n' > package.json",
          "git add package.json && git commit -q -m one && cd ..",
          "git clone -q --bare upstream-work upstream.git",
          "git clone -q --bare upstream.git mirror.git",
          "git --git-dir=mirror.git remote remove origin",
          "git clone -q mirror.git checkout",
          "cd upstream-work && git tag v0.4.2 && git push -q ../upstream.git v0.4.2",
        ].join(" && "));
        expect(setup.status, setup.stderr).toBe(0);
        const result = spawnSync(posixShell!, ["-c", [
          stubs,
          shellFunctionFrom(menu, "cp_version_at"),
          shellFunctionFrom(menu, "cp_refresh_local_origin"),
          'ROOT_DIR="$DIR/checkout"; CLEAN_PAY_UPSTREAM="$DIR/upstream.git"',
          'cp_version_at "$(git -C "$ROOT_DIR" rev-parse HEAD)"; echo',
          "cp_refresh_local_origin",
          'git --git-dir="$DIR/mirror.git" tag',
        ].join("\n")], { encoding: "utf8", env: { ...process.env, DIR: shellPath(dir) } });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toMatch(/^0\.4\.1 \([0-9a-f]{7}\)$/m);
        expect(result.stdout).toContain("локального зеркала");
        expect(result.stdout).toContain("OK Зеркало обновлено");
        expect(result.stdout).toMatch(/^v0\.4\.2$/m);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, shellIntegrationTimeout);

    it("updates an older Remnashop before building a Clean Pay that needs a newer schema", () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-floor-"));
      try {
        const script = (current: string, answer: string, afterUpdate: string) => [
          stubs,
          shellFunctionFrom(menu, "rev_num"),
          shellFunctionFrom(menu, "cp_check_remnashop_floor"),
          "rs_v1() { return 1; }",
          'cp_version_at() { printf "0.5.0"; }',
          'git() { printf "repository_minimum_revision=0060\\n"; }',
          "container_exists() { return 0; }",
          `printf %s "${current}" > "$DIR/rev"`,
          'db_query() { cat "$DIR/rev"; }',
          `ask_yes_no() { [ "${answer}" = yes ]; }`,
          `rs_update() { printf "RS_UPDATE\\n"; printf %s "${afterUpdate}" > "$DIR/rev"; }`,
          'RS_DB=remnashop-db; ROOT_DIR="$DIR"',
          "cp_check_remnashop_floor target",
        ].join("\n");

        const fresh = run(dir, script("0060", "no", "0060"));
        expect(fresh.status, fresh.stdout).toBe(0);
        expect(fresh.stdout).toContain("Схема Remnashop 0060 подходит");
        expect(fresh.stdout).not.toContain("RS_UPDATE");

        const declined = run(dir, script("0059", "no", "0059"));
        expect(declined.status).toBe(1);
        expect(declined.stdout).toContain("нужен Remnashop со схемой не ниже 0060, сейчас 0059");
        expect(declined.stdout).toContain("ничего не изменено");

        const updated = run(dir, script("0059", "yes", "0060"));
        expect(updated.status, updated.stdout).toBe(0);
        expect(updated.stdout).toContain("RS_UPDATE");
        expect(updated.stdout).toContain("Remnashop готов (схема 0060)");

        const stillOld = run(dir, script("0059", "yes", "0059"));
        expect(stillOld.status).toBe(1);
        expect(stillOld.stdout).toContain("всё ещё 0059");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, shellIntegrationTimeout);

    it("creates the Web Push keys once and never replaces an existing pair", () => {
      const dir = mkdtempSync(join(tmpdir(), "rs-vapid-"));
      try {
        const publicKey = `B${"a".repeat(86)}`;
        const privateKey = "k".repeat(43);
        const script = [
          stubs,
          shellFunctionFrom(menu, "env_get"),
          shellFunctionFrom(menu, "rs_env_set"),
          shellFunctionFrom(menu, "rs_ensure_push_keys"),
          `docker() { printf "WEB_PUSH_VAPID_PUBLIC_KEY=${publicKey}\\nWEB_PUSH_VAPID_PRIVATE_KEY=${privateKey}\\n"; }`,
          'REMNASHOP_DIR="$DIR"',
          "rs_ensure_push_keys remnashop:new",
        ].join("\n");
        writeFileSync(join(dir, ".env"), "EMAIL_FROM_EMAIL=support@example.org\n# WEB_PUSH_VAPID_PUBLIC_KEY=\n");

        const first = run(dir, script);
        expect(first.status, first.stdout + first.stderr).toBe(0);
        const env = readFileSync(join(dir, ".env"), "utf8");
        expect(env).toContain(`WEB_PUSH_VAPID_PUBLIC_KEY=${publicKey}`);
        expect(env).toContain(`WEB_PUSH_VAPID_PRIVATE_KEY=${privateKey}`);
        expect(env).toContain("WEB_PUSH_VAPID_SUBJECT=mailto:support@example.org");

        writeFileSync(join(dir, ".env"), "WEB_PUSH_VAPID_PUBLIC_KEY=existing\n");
        const second = run(dir, script);
        // 1: nothing written, so the caller does not restart Remnashop.
        expect(second.status).toBe(1);
        expect(readFileSync(join(dir, ".env"), "utf8")).toBe("WEB_PUSH_VAPID_PUBLIC_KEY=existing\n");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, shellIntegrationTimeout);
  });

  it("checks the Remnashop schema before the Clean Pay backup and build", () => {
    const update = functionBody("cp_update");
    expectBefore(update, 'cp_check_remnashop_floor "$target"', "require_backup");
    expectBefore(update, 'cp_check_remnashop_floor "$target"', 'sh "$DEPLOY_SCRIPT" build');
    expectBefore(functionBody("rs_update"), "require_backup", 'rs_ensure_push_keys "$image"');
    expect(functionBody("rs_update")).toContain("rs_bulk_email_hint");
    expectBefore(update, 'sh "$DEPLOY_SCRIPT" install', "rs_push_keys_followup");
    expectBefore(functionBody("rs_link"), "rs_sync_auth_key restart", "rs_push_keys_followup");
    expect(functionBody("print_summary")).toContain("нет ключей Web Push");
  });

  it("configures the separate bulk SMTP from the menu after a backup", () => {
    expect(menu).toContain("menu_item 12 'SMTP рассылок: копии уведомлений и новости на e-mail'");
    expect(menu).toContain("12) run_action rs_bulk_email ;;");
    expect(menu).toContain("remnashop-bulk-email) run_action rs_bulk_email ;;");
    const body = functionBody("rs_bulk_email");
    expectBefore(body, "backup_create before-bulk-email", 'rs_env_set "$env" BULK_EMAIL_ENABLED true');
    expect(body).toContain("ask_secret");
    expect(body).toContain("rs_wait_healthy");
  });

  describe.skipIf(!posixShell)("after the move to RemnaShop 1.2", () => {
    /** The real menu against a docker that records its calls. */
    function stand(mode: "v1" | "", { panel = "3.4.11", failing = "" } = {}) {
      const root = mkdtempSync(join(tmpdir(), "cp-menu-v1-"));
      for (const dir of ["bin", "deploy/prod", "old", "new", "backups"]) mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, "deploy/prod/.env"),
        `CLEAN_PAY_REMNASHOP_API=${mode}\nREMNASHOP_ENV_FILE=${root}/old/.env\n`, { mode: 0o600 });
      writeFileSync(join(root, "deploy/prod/menu.env"), `BACKUP_DIR=${root}/backups\n`);
      writeFileSync(join(root, "old/.env"), "OLD=1\n");
      writeFileSync(join(root, "old/docker-compose.yml"), "services: {}\n");
      writeFileSync(join(root, "new/.env"), "DATABASE_NAME=shop_new\nAPP_CRYPT_KEY=x\n");
      writeFileSync(join(root, "new/docker-compose.yml"), "services: {}\n");
      writeFileSync(join(root, "bin/docker"), `#!/bin/bash
echo "$*" | tr '\n' ' ' >> "${root}/calls"; echo >> "${root}/calls"
[[ -n "${failing}" && "$*" == *"${failing}"* ]] && exit 1
case "$*" in
  *working_dir*remnashop) echo "${root}/new" ;;
  *State.Running*) echo true ;;
  *package.json*) echo ${panel} ;;
  *pg_restore*--list*) cat >/dev/null; echo "1; TABLE" ;;
  *pg_dump*|*tar*) echo "data of: $*" ;;
  *database_size*) echo 1048576 ;;
esac
exit 0
`, { mode: 0o755 });
      const run = (...args: string[]) => spawnSync("bash", ["menu.sh", ...args], {
        encoding: "utf8", input: "1\n",
        env: { ...process.env, NO_COLOR: "1", CLEAN_PAY_MENU_ROOT: root, PATH: `${join(root, "bin")}:${process.env.PATH}` },
      });
      const backup = () => join(root, "backups", readdirSync(join(root, "backups")).find((name) => name.startsWith("20"))!);
      return { root, run, backup, calls: () => readFileSync(join(root, "calls"), "utf8") };
    }

    it("backs up the new shop's database and settings next to the old ones", () => {
      const { root, run, backup } = stand("v1");
      try {
        const result = run("backup", "test");
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(readFileSync(join(backup(), "remnashop-v1.dump"), "utf8")).toMatch(/sh shop_new\s*$/u);
        expect(readFileSync(join(backup(), "remnashop.dump"), "utf8")).not.toContain("shop_new");
        expect(readdirSync(join(backup(), "config/remnashop-v1")).sort()).toEqual([".env", "docker-compose.yml"]);
        expect(readFileSync(join(backup(), "SHA256SUMS"), "utf8")).toContain("remnashop-v1.dump");

        const restore = run("restore-help");
        expect(restore.status, restore.stdout + restore.stderr).toBe(0);
        expect(restore.stdout).toContain("DROP DATABASE IF EXISTS shop_new WITH (FORCE)");
        expect(restore.stdout).toContain(`cd ${root}/new && docker compose up -d --no-deps remnashop `);
        // Starting the fork over the new shop is never part of a restore.
        expect(restore.stdout).not.toContain(`cd ${root}/old`);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, shellIntegrationTimeout);

    it("does not call a backup complete without the new shop's database or key", () => {
      for (const failing of ["sh shop_new", "key"]) {
        const { root, run } = stand("v1", { failing });
        try {
          if (failing === "key") rmSync(join(root, "new/.env"));
          expect(run("backup", "test").status).not.toBe(0);
          expect(readdirSync(join(root, "backups")).some((name) => name.endsWith(".FAILED"))).toBe(true);
        } finally { rmSync(root, { recursive: true, force: true }); }
      }
    }, shellIntegrationTimeout);

    it("refuses the fork's actions before touching anything", () => {
      const { root, run, calls } = stand("v1");
      try {
        for (const action of ["remnashop-update", "remnashop-install", "remnashop-link", "remnashop-bulk-email"]) {
          const result = run(action);
          expect(result.status, action).not.toBe(0);
          expect(result.stderr, action).toContain("запустил бы старый магазин поверх нового");
        }
        expect(calls()).not.toMatch(/^(?:compose|stop|run|exec)\b/mu);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, shellIntegrationTimeout);

    it("asks each shop for its own panel branch", () => {
      for (const [mode, panel, ok] of [["", "2.8.1", true], ["", "3.4.11", false], ["v1", "3.4.11", true], ["v1", "2.8.1", false]] as const) {
        const { root, run } = stand(mode, { panel });
        try {
          const version = run("status").stdout.split("\n").find((line) => line.includes("Версия панели"));
          expect(version?.includes("нужна"), `${mode} ${panel}: ${version}`).toBe(!ok);
        } finally { rmSync(root, { recursive: true, force: true }); }
      }
    }, shellIntegrationTimeout);
  });
});
