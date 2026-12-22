import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const move = path.resolve("scripts/remnashop-v1/move");
const clean = { ...process.env, NO_COLOR: "1", LC_ALL: "C.UTF-8" };

/** The real menu without its last lines, which would open it; steps are replaced by a test. */
function menu() {
  const root = mkdtempSync(path.join(tmpdir(), "move-menu-"));
  mkdirSync(path.join(root, "deploy/prod"), { recursive: true });
  mkdirSync(path.join(root, "old")); mkdirSync(path.join(root, "bin"));
  cpSync(move, path.join(root, "scripts/remnashop-v1/move"), { recursive: true });
  const text = readFileSync("menu.sh", "utf8");
  writeFileSync(path.join(root, "library.sh"), text.slice(0, text.indexOf('\nload_settings\ncase "${1:-menu}"')));
  writeFileSync(path.join(root, "deploy/prod/.env"), `APP_URL=https://pay.example.com\nREMNASHOP_ENV_FILE=${root}/old/.env\n`);
  writeFileSync(path.join(root, "deploy/prod/menu.env"), `BACKUP_DIR=${root}/backups\n`);
  writeFileSync(path.join(root, "old/.env"), [
    "APP_DOMAIN=shop.example.com", 'APP_CRYPT_KEY="crypt=="', "BOT_OWNER_ID=7", "BOT_TOKEN=1:secret", "REMNAWAVE_HOST=remnawave",
    "REMNAWAVE_TOKEN=panel", "REMNAWAVE_WEBHOOK_SECRET=hook", "DATABASE_PASSWORD='p w'", "REDIS_NAME=1", "",
  ].join("\n"));
  writeFileSync(path.join(root, "bin/docker"), "#!/bin/sh\nexit 1\n"); chmodSync(path.join(root, "bin/docker"), 0o755);
  const run = (body: string, input = "") => spawnSync("bash", ["-c", `. "${root}/library.sh"; load_settings\n${body}`], {
    encoding: "utf8", input, env: { ...clean, CLEAN_PAY_MENU_ROOT: root, PATH: `${root}/bin:${process.env.PATH}` },
  });
  return { root, run, state: () => readFileSync(path.join(root, "deploy/prod/move.env"), "utf8") };
}

const steps = `
need_docker() { :; }; mv_require_fork() { :; }; mv_target_exists() { return 1; }; mv_checklist() { :; }
require_backup() { echo "DID backup"; }; backup_create() { echo "DID copy after"; }
mv_step_stop() { echo "DID stop"; }; mv_step_panel() { echo "DID panel"; }
mv_step_data() { echo "DID data"; [ ! -f "$ROOT_DIR/broken" ] || die 'data failed'; }
mv_step_emails() { echo "DID emails"; }; mv_proxy_forward() { echo "DID proxy"; }
mv_step_shop() { echo "DID shop"; }; mv_step_site() { echo "DID site"; }
mv_set PREPARED 1
`;
const did = (text: string) => [...text.matchAll(/^DID (.*)$/gmu)].map(match => match[1]);

describe("the move as a menu item", () => {
  it("continues after a failure with the step that failed and never repeats the others", () => {
    const { root, run, state } = menu();
    writeFileSync(path.join(root, "deploy/prod/move.env"), `V1_DIR=${root}/new\n`);
    mkdirSync(path.join(root, "new")); writeFileSync(path.join(root, "new/.env"), "");
    writeFileSync(path.join(root, "broken"), "");
    const first = run(`${steps} run_action mv_run`, "ПЕРЕЕХАТЬ\n");
    expect(first.status).not.toBe(0);
    expect(did(first.stdout), first.stderr).toEqual(["backup", "stop", "panel", "data"]);
    expect(state()).toContain("STAGE=3\n");

    spawnSync("rm", [path.join(root, "broken")]);
    const second = run(`${steps} run_action mv_run`);
    expect(did(second.stdout), second.stderr).toEqual(["data", "emails", "proxy", "shop", "site", "copy after"]);
    expect(state()).toContain("STAGE=8\n");
    expect(did(run(`${steps} run_action mv_run`).stdout)).toEqual([]);
  });

  it("starts nothing without preparation or the typed word", () => {
    const { root, run } = menu();
    expect(run("need_docker() { :; }; run_action mv_run").stderr).toContain("Подготовить переезд");
    writeFileSync(path.join(root, "deploy/prod/move.env"), `V1_DIR=${root}/new\n`);
    mkdirSync(path.join(root, "new")); writeFileSync(path.join(root, "new/.env"), "");
    expect(did(run(`${steps} run_action mv_run`, "да\n").stdout)).toEqual([]);
  });

  it("hands the old shop's own settings over even when mail and the bot stay behind", () => {
    const { root, run } = menu();
    writeFileSync(path.join(root, "old/.env"), "BOT_SUPPORT_USERNAME=help_me\nBOT_TOKEN=1:x\n");
    const result = run(`mv_v1_compose() { :; }; mv_wait_healthy() { :; }; mv_set OWNER 1; mv_set OWNER_LOGIN boss
      timedatectl() { echo Europe/Moscow; }; db_query() { echo '{"menu": {"buttons": []}, "backup": {"enabled": true}}'; }
      ask_value() { echo boss; }; ask_secret() { echo topsecret; }; ask_yes_no() { return 1; }
      mv_script() { cat >"${root}/given"; }; mv_step_shop`);
    expect(result.status, result.stderr).toBe(0);
    const given = readFileSync(path.join(root, "given"), "utf8").split("\n");
    expect(given.slice(0, 3)).toEqual(["boss", "topsecret", "shop"]);
    expect(given).toEqual(expect.arrayContaining(["BOT_SUPPORT_USERNAME=help_me", "SHOP_TIMEZONE=Europe/Moscow",
      'OLD_SHOP={"menu": {"buttons": []}, "backup": {"enabled": true}}']));
    expect(result.stdout).toContain("без них клиентам нечем войти");
    expect(result.stdout + result.stderr).not.toContain("topsecret");
  });

  it("carries browser notifications, and moves on without them when that fails", () => {
    const { root, run } = menu();
    writeFileSync(path.join(root, "old/.env"), "WEB_PUSH_VAPID_PRIVATE_KEY=topsecret\nBOT_TOKEN=1:x\n");
    const step = (push: string) => run(`mv_target_exists() { return 1; }; mv_set WORK_DIR "${root}/work"; mkdir -p "${root}/work"
      container_running() { return 1; }
      mv_script() { [ "$1" = run ] && return 0; cat >"${root}/given"; ${push}; }
      mv_step_data; echo "went on"`);
    const good = step('echo "push keys: carried, devices carried: 41, left: 1"');
    expect(good.stdout, good.stderr).toMatch(/перенесено устройств 41, не перенесено 1[^]*went on/u);
    expect(readFileSync(path.join(root, "given"), "utf8")).toBe("WEB_PUSH_VAPID_PRIVATE_KEY=topsecret\n");
    expect(good.stdout + good.stderr).not.toContain("topsecret");
    const bad = step("return 1");
    expect(bad.stdout).toContain("went on");
    expect(bad.stdout + bad.stderr).toContain("не перенеслись");
  });

  it("writes the new shop's settings from the old ones and leaves the old database alone", () => {
    const { root, run } = menu();
    mkdirSync(path.join(root, "new"));
    const result = run(`mv_write_env "${root}/new"`);
    expect(result.status, result.stderr).toBe(0);
    const env = readFileSync(path.join(root, "new/.env"), "utf8");
    expect(env).toContain('APP_CRYPT_KEY="crypt=="\n');
    expect(env).toContain("DATABASE_PASSWORD='p w'\n");
    expect(env).toContain("DATABASE_NAME=remnashop_v1\nREDIS_NAME=2\n");
    expect(env).toContain("CABINET_DOMAIN=pay.example.com\n");
    expect(env).toMatch(/^CABINET_PROXY_SECRET=[0-9a-f]{64}$/mu);
    // The bot moves only when the owner says so.
    expect(env).not.toContain("BOT_TOKEN");
    writeFileSync(path.join(root, "old/.env"), "APP_DOMAIN=shop.example.com\n");
    expect(run(`mv_write_env "${root}/new"`).stderr).toContain("APP_CRYPT_KEY");
  });

  it("gives the bot another port when the fork's database holds 5001", () => {
    const { root, run, state } = menu();
    writeFileSync(path.join(root, "bin/ss"), "#!/bin/sh\necho 'LISTEN 0 1 127.0.0.1:5001 0.0.0.0:*'\necho 'LISTEN 0 1 [::]:15011 [::]:*'\n");
    chmodSync(path.join(root, "bin/ss"), 0o755);
    mkdirSync(path.join(root, "new")); writeFileSync(path.join(root, "new/docker-compose.yml"), "");
    run(`mv_write_stack "${root}/new"`);
    const override = readFileSync(path.join(root, "new/docker-compose.override.yml"), "utf8");
    expect(override).toContain("- 127.0.0.1:5011:5001\n");
    expect(override).toContain("- 127.0.0.1:9110:9110\n");
    expect(state()).toContain("BOT_PORT=5011\n");
    writeFileSync(path.join(root, "Caddyfile"), "shop.example.com {\n  reverse_proxy localhost:5000\n}\n");
    expect(run(`mv_caddy_rules "${root}/Caddyfile" shop.example.com 5011`).stdout).toContain("reverse_proxy localhost:5011\n");
  });

  it("keeps the old shop's local route to the panel", () => {
    const { root, run } = menu();
    mkdirSync(path.join(root, "new")); writeFileSync(path.join(root, "new/docker-compose.yml"), "");
    const write = (hosts: string) => {
      run(`docker() { [ "$1" != inspect ] || printf '${hosts}'; }; mv_write_stack "${root}/new"`);
      return readFileSync(path.join(root, "new/docker-compose.override.yml"), "utf8");
    };
    const kept = write("panel.example.com:192.168.0.5\\n\\n");
    expect(kept.match(/    extra_hosts:\n      - "panel\.example\.com:192\.168\.0\.5"\n/gu)).toHaveLength(4);
    expect(write("")).not.toContain("extra_hosts");
  });

  it("asks before a rollback that would lose payments", () => {
    const { root, run } = menu();
    writeFileSync(path.join(root, "deploy/prod/move.env"), "STAGE=8\n");
    writeFileSync(path.join(root, "deploy.sh"), `echo "DID $1"\n`);
    const text = (paid: string, input: string) => run(`need_docker() { :; }; mv_new_payments() { printf ${paid}; }; run_action mv_rollback`, input);
    expect(did(text("3", "ОТКАТИТЬ\n").stdout)).toEqual([]);
    expect(did(text("'?'", "ОТКАТИТЬ\n").stdout)).toEqual([]);
    expect(did(text("0", "ОТКАТИТЬ\n").stdout)[0]).toBe("down");
  });

  it("gives the bot back on a rollback", () => {
    const { root, run } = menu();
    run("mv_reset_webhook");
    expect(readFileSync(path.join(root, "old/.env"), "utf8")).toContain("\nBOT_RESET_WEBHOOK=true\n");
  });

  it("accepts only a plain SSH address", () => {
    const { run } = menu();
    for (const [address, good] of [["root@panel.example.com", true], ["root@10.0.0.1 -p 22", true], ["-oProxyCommand=x", false], ["a b", false], ["a;b", false]] as const) {
      expect(run(`mv_valid_ssh '${address}'`).status === 0, address).toBe(good);
    }
  });
});

describe("rules for Caddy", () => {
  const rules = (file: string, domain = "shop.example.com") => {
    const { root, run } = menu();
    writeFileSync(path.join(root, "Caddyfile"), file);
    return run(`mv_caddy_rules "${root}/Caddyfile" ${domain}`);
  };
  const options = "{\n  servers :443 {\n    timeouts {\n    }\n  }\n}\n\n";

  it("adds the bot and closes the registration on every way to the shop", () => {
    const other = "pay.example.com {\n  reverse_proxy clean-pay:4000\n}\n";
    const result = rules(`${options}https://shop.example.com {\n  reverse_proxy remnashop:5000\n}\n# a { brace\nmirror.example.com {\n  handle /a {\n    reverse_proxy remnashop:5000 {\n      header_up Host {host}\n    }\n  }\n}\n${other}`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.startsWith(options)).toBe(true);
    expect(result.stdout.endsWith(other)).toBe(true);
    expect(result.stdout.match(/remnashop-telegram:5001/gu)).toHaveLength(1);
    expect(result.stdout.match(/respond 403/gu)).toHaveLength(2);
  });

  it("follows a proxy on the host itself", () => {
    expect(rules("shop.example.com {\n  reverse_proxy 127.0.0.1:5000\n}\n").stdout).toContain("reverse_proxy 127.0.0.1:5001");
  });

  it("leaves to the owner what it does not understand", () => {
    expect(rules("other.example.com {\n  reverse_proxy remnashop:5000\n}\n").status).not.toBe(0);
    expect(rules("shop.example.com {\n  import shop\n}\n").status).not.toBe(0);
    expect(rules("shop.example.com {\n  reverse_proxy remnashop:5000\n").status).not.toBe(0);
  });
});

describe("the panel's own script", () => {
  /** A docker that keeps the running version in a file; "up" starts what the compose file says. */
  function panel() {
    const root = mkdtempSync(path.join(tmpdir(), "move-panel-"));
    const at = (name: string) => path.join(root, name);
    mkdirSync(at("bin"));
    writeFileSync(at(".env"), "JWT_AUTH_SECRET=keep\n");
    writeFileSync(at("docker-compose.yml"), "services:\n  remnawave:\n    image: remnawave/backend:2\n");
    writeFileSync(at("running"), "2.8.1");
    writeFileSync(at("bin/docker"), `#!/bin/bash
cd "${root}"; echo "$*" >> calls
tag() { sed -n 's/.*remnawave\\/backend://p' docker-compose.yml; }
case "$*" in
  *working_dir*) echo "${root}";; *config_files*) echo "${root}/docker-compose.yml";; *compose.service*) echo remnawave;;
  *Config.Image*) echo "remnawave/backend:$(tag)";; *State.Status*) echo running/healthy;; "inspect -f"*) echo sha256:old;;
  *package.json*) cat running;; *pg_dump*) echo "dump of $(cat running)";; *--list*) cat >/dev/null;; *pg_restore*) cat > restored;;
  *"config --images"*) echo "remnawave/backend:$(tag)";;
  *" up "*) [ ! -f broken ] || exit 1; case $(tag) in 2) echo 2.8.1;; *) tag;; esac > running;;
esac
`);
    chmodSync(at("bin/docker"), 0o755);
    const run = (command: string) => spawnSync("bash", ["-s", "--", command], {
      encoding: "utf8", input: readFileSync(path.join(move, "panel.sh"), "utf8"),
      env: { ...clean, PATH: `${at("bin")}:${process.env.PATH}`, PANEL_COPY_DIR: at("copy") },
    });
    return { at, run, read: (name: string) => readFileSync(at(name), "utf8") };
  }

  it("goes to 3.x with the same secret and comes back from the copy", () => {
    const { at, run, read } = panel();
    const up = run("upgrade");
    expect(up.status, up.stderr).toBe(0);
    expect(read("running").trim()).toBe("3.4.11");
    expect(read(".env")).toBe("APP_SECRET=keep\n\nSERVICE_SNI_VERIFICATION=false\n");
    expect(read("calls")).toContain("up -d --no-deps remnawave");

    const back = run("rollback");
    expect(back.status, back.stderr).toBe(0);
    expect(read("restored")).toBe("dump of 2.8.1\n");
    expect(read(".env")).toBe("JWT_AUTH_SECRET=keep\n");
    expect(read("running").trim()).toBe("2.8.1");
    // The next attempt must take a copy of its own.
    expect(existsSync(at("copy/complete"))).toBe(false);
  });

  it("never replaces the good copy after a failed start", () => {
    const { at, run, read } = panel();
    writeFileSync(at("broken"), "");
    expect(run("upgrade").status).not.toBe(0);
    const dump = read("copy/panel.dump");
    writeFileSync(at("running"), "2.9.9");
    run("upgrade");
    expect(read("copy/panel.dump")).toBe(dump);
  });

  it("does not touch the database without a complete copy", () => {
    const { at, run, read } = panel();
    writeFileSync(at("running"), "3.4.11");
    expect(run("rollback").stderr).toContain("nothing was changed");
    expect(read("calls")).not.toContain("DROP DATABASE");
  });
});

describe("settings carried into the new shop", () => {
  async function carry(lines: string[], refuse = "") {
    const seen: { url: string; body: Record<string, unknown>; token?: string }[] = [];
    const server = createServer((request, response) => {
      let raw = "";
      request.on("data", chunk => { raw += chunk; });
      request.on("end", () => {
        const url = request.url!.replace("/api/v1", "");
        seen.push({ url, body: JSON.parse(raw || "null"), token: request.headers.authorization });
        response.statusCode = url === refuse ? 400 : 200;
        response.end(JSON.stringify(url === "/auth/login" ? { access_token: "t" } : url === "/settings/locales" ? { active: ["ru", "en"] }
          : url === "/dialogs/windows" ? { items: [{ key: "menu.main", buttons: shown }] } : { message: "no" }));
      });
    });
    await new Promise<void>(done => { server.listen(0, "127.0.0.1", done); });
    const child = spawn("python3", [path.join(move, "settings.py")], { env: { ...clean, APP_PORT: String((server.address() as AddressInfo).port) } });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
    child.stdin.end(lines.join("\n"));
    const code = await new Promise(done => { child.on("close", done); });
    server.close();
    return { seen, output, code };
  }
  const connect = { id: 1, row: 6, column: 0, text_key: "btn-menu.connect", style: null, visibility_condition: "menu_connectable", link_type: "url", action_key: null,
    target_window_key: null, url_value: "${subscription_url}", is_hidden: false, is_system: true, is_required: true };
  // A label left by an earlier attempt is replaced, not doubled.
  const shown = [connect, { ...connect, row: 7, text_key: "msg-dialog-custom-fork-1" }];
  const env = ["EMAIL_ENABLED=true", "EMAIL_HOST=smtp.example.com", "EMAIL_PORT=465", "EMAIL_USE_TLS=false", "EMAIL_USE_SSL=true",
    'EMAIL_PASSWORD="hidden=1"', "EMAIL_FROM_EMAIL=shop@example.com", "BULK_EMAIL_ENABLED=false", "BULK_EMAIL_HOST=bulk", "BOT_TOKEN=1:hidden",
    "TURNSTILE_SITE_KEY=site", "TURNSTILE_SECRET_KEY=hidden2"];

  it("sends what was asked for and prints no secret", async () => {
    const { seen, output, code } = await carry(["boss", "hidden-password", "mail,captcha,bot", ...env]);
    expect(code, output).toBe(0);
    expect(seen.map(call => call.url)).toEqual(["/auth/login", "/settings/email", "/settings/email/actions/test", "/settings/cabinet-auth", "/settings/bot", "/settings/bot/actions/restart"]);
    expect(seen[1]!.body).toEqual({ host: "smtp.example.com", port: 465, security: "TLS", password: "hidden=1", from_address: "shop@example.com" });
    expect(seen[1]!.token).toBe("Bearer t");
    expect(output).not.toContain("hidden");
  });

  const old = (buttons: object[]) => `OLD_SHOP=${JSON.stringify({ backup: { enabled: true, interval_hours: 24, max_files: 7 }, menu: { buttons } })}`;
  const button = (rest: object) => ({ index: 1, text: "Правила", type: "URL", color: "success", payload: "https://example.com/a?b=c", is_active: true, required_role: 1, subscribers_only: false, ...rest });

  it("carries the support contact, the time zone, the backup and the bot's own buttons", async () => {
    const { seen, output, code } = await carry(["boss", "x", "shop", "BOT_SUPPORT_USERNAME=help_me", "SHOP_TIMEZONE=Europe/Moscow", old([
      button({ index: 2, text: "Для своих", required_role: 3, color: null }), button({}), button({ index: 3, text: "Скрытая", is_active: false }),
      button({ index: 4, text: "btn-test", is_active: false }), button({ index: 5, text: "Копия", type: "COPY" }), button({ index: 6, text: "Подписчикам", subscribers_only: true }),
    ])]);
    expect(code, output).toBe(0);
    const sent = (url: string) => seen.filter(call => call.url === url).map(call => call.body);
    expect(sent("/settings/shop")).toEqual([{ support_telegram: "help_me" }, { timezone: "Europe/Moscow" }]);
    expect(sent("/backups/settings")).toEqual([{ enabled: true, interval_hours: 24, max_files: 7 }]);
    const [first, last] = sent("/dialogs/windows/menu.main/buttons") as { buttons: Record<string, unknown>[] }[];
    // A new button starts with a stand-in label, so it stays hidden until its own is saved.
    expect(first!.buttons.slice(1).every(item => item.is_hidden)).toBe(true);
    expect(last!.buttons.map(item => [item.text_key, item.row, item.style, item.visibility_condition, item.is_hidden])).toEqual([
      ["btn-menu.connect", 6, null, "menu_connectable", false],
      ["msg-dialog-custom-fork-1", 7, "success", null, false],
      ["msg-dialog-custom-fork-2", 8, null, "is_staff", false],
      ["msg-dialog-custom-fork-3", 9, "success", null, true],
      ["msg-dialog-custom-fork-4", 10, "success", null, true],
    ]);
    expect(last!.buttons.map(item => item.link_type)).toEqual(["url", "url", "url", "url", "url"]);
    expect(sent("/dialogs/text/en/msg-dialog-custom-fork-1")).toEqual([{ value: "Правила" }]);
    expect(output).toContain("left button Копия");
    expect(output).toContain("left button Подписчикам");
  });

  it("never shows a button whose label was refused", async () => {
    const { seen, code } = await carry(["boss", "x", "shop", old([button({})])], "/dialogs/text/ru/msg-dialog-custom-fork-1");
    expect(code).toBe(1);
    const puts = seen.filter(call => call.url.endsWith("/buttons"));
    expect(puts).toHaveLength(1);
    expect((puts[0]!.body as { buttons: { is_hidden: boolean }[] }).buttons.at(-1)!.is_hidden).toBe(true);
  });

  it("changes nothing when the fork had nothing of its own", async () => {
    const { seen, code } = await carry(["boss", "x", "shop", "OLD_SHOP=", "SHOP_TIMEZONE="]);
    expect(code).toBe(0);
    expect(seen.map(call => call.url)).toEqual(["/auth/login", "/dialogs/windows"]);
  });

  it("leaves the bot alone unless asked and reports a refusal", async () => {
    const { seen, output, code } = await carry(["boss", "x", "mail", ...env], "/settings/email/actions/test");
    expect(code).toBe(1);
    expect(output).toContain("failed test-letter (400) no");
    expect(seen.some(call => call.url.startsWith("/settings/bot"))).toBe(false);
    expect((await carry(["boss", "x", "mail", ...env], "/auth/login")).code).toBe(2);
  });
});
