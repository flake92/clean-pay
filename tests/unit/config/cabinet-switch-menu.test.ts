import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const site = (upstream = "clean-pay:4000") => `{
  servers :443 {
    timeouts {
    }
  }
}

shop.example.com {
  reverse_proxy remnashop:5000
}

pay.example.com {
  encode gzip zstd
  @partners path /partners /partners/*
  handle @partners {
    respond 404
  }

  handle {
    reverse_proxy ${upstream}
  }
}
`;

/**
 * The real menu over a server of files: Caddy "loads" the Caddyfile on reload, and curl
 * shows the cabinet the loaded file leads to. Files named refuse-* and broken-* spoil a step.
 */
function menu(caddyfile = site()) {
  const root = mkdtempSync(path.join(tmpdir(), "cabinet-menu-"));
  const file = (name: string) => path.join(root, name);
  for (const dir of ["deploy/prod", "shop", "bin"]) mkdirSync(file(dir), { recursive: true });
  for (const dir of ["move", "cabinet"]) cpSync(`scripts/remnashop-v1/${dir}`, file(`scripts/remnashop-v1/${dir}`), { recursive: true });
  const text = readFileSync("menu.sh", "utf8");
  writeFileSync(file("library.sh"), text.slice(0, text.indexOf('\nload_settings\ncase "${1:-menu}"')));
  writeFileSync(file("deploy/prod/.env"), "APP_URL=https://pay.example.com\nCLEAN_PAY_REMNASHOP_API=v1\n");
  writeFileSync(file("deploy/prod/menu.env"), `BACKUP_DIR=${root}/backups\nCADDYFILE=${root}/Caddyfile\n`);
  writeFileSync(file("shop/.env"), "CABINET_DOMAIN=pay.example.com\nCABINET_PROXY_SECRET=0123456789abcdef-secret\n");
  writeFileSync(file("shop-image"), "ghcr.io/remnashop/remnashop:v1.2.1");
  writeFileSync(file("Caddyfile"), caddyfile);
  writeFileSync(file("loaded"), caddyfile);
  writeFileSync(file("bin/docker"), `#!/bin/bash
R="${root}"
case "$*" in
  "version"*) echo 28 ;;
  "compose version"*) echo 2.40.0 ;;
  "ps --format"*) echo caddy ;;
  "ps -a"*service=app*) echo clean-pay-app-1 ;;
  "inspect -f"*"caddy") echo "/caddy $R/Caddyfile" ;;
  "inspect -f"*Config.Image*" remnashop") cat "$R/shop-image" ;;
  "inspect -f"*Config.Image*" remnashop-cabinet") sed -n 's/^ *image: //p' "$R/remnashop-cabinet/docker-compose.yml" ;;
  "inspect -f"*working_dir*" remnashop") echo "$R/shop" ;;
  "inspect -f"*working_dir*" remnashop-cabinet") cat "$R/cabinet-owner" 2>/dev/null || echo "$R/remnashop-cabinet" ;;
  "inspect -f"*Networks*) echo shop-net ;;
  "inspect -f"*) echo true ;;
  "inspect remnashop-cabinet") [ -f "$R/cabinet-up" ] ;;
  "inspect "*) ;;
  "compose up -d"*) echo "$PWD" > "$R/cabinet-up" ;;
  "exec caddy caddy validate"*) [ ! -f "$R/refuse-caddyfile" ] || ! grep -q remnashop-cabinet:80 "$R/Caddyfile" ;;
  "exec caddy caddy reload"*) cp "$R/Caddyfile" "$R/loaded" ;;
  "exec caddy wget"*) [ ! -f "$R/broken-cabinet" ] && [ -f "$R/cabinet-up" ] && echo telegram-launch.js ;;
  *) exit 1 ;;
esac
`);
  writeFileSync(file("bin/curl"), `#!/bin/bash
[ ! -f "${root}/no-hairpin" ] || exit 7
if grep -v '#was' "${root}/loaded" | grep -q 'reverse_proxy remnashop-cabinet:80'; then
  [ ! -f "${root}/broken-site" ] || exit 22
  echo telegram-launch.js
else echo clean-pay; fi
`);
  writeFileSync(file("bin/sleep"), "#!/bin/sh\n");
  for (const name of ["docker", "curl", "sleep"]) chmodSync(file(`bin/${name}`), 0o755);
  const run = (body: string, input = "") => spawnSync("bash", ["-c", `. "${root}/library.sh"; load_settings\n${body}`], {
    encoding: "utf8", input, env: { ...process.env, NO_COLOR: "1", LC_ALL: "C.UTF-8", CLEAN_PAY_MENU_ROOT: root, PATH: `${root}/bin:${process.env.PATH}` },
  });
  const read = (name: string) => readFileSync(file(name), "utf8");
  const put = (name: string, value = "") => writeFileSync(file(name), value);
  return { root, file, run, read, put, to: (cabinet: string, answer = "да\n") => run(`run_action cab_switch ${cabinet}`, answer) };
}

describe("the choice of the customer cabinet", () => {
  it("goes to RemnaShop's cabinet and back, leaving the owner's file as it was", () => {
    const { file, read, run, to } = menu();
    const inode = statSync(file("Caddyfile")).ino;
    const there = to("remnashop");
    expect(there.status, there.stderr).toBe(0);
    expect(read("loaded")).toBe(read("Caddyfile"));
    expect(read("Caddyfile")).toContain("    reverse_proxy remnashop-cabinet:80\n");
    expect(run("cab_current").stdout).toBe("remnashop");
    expect(run("cab_summary").stdout).toContain("RemnaShop v1.2.1");

    const back = to("clean-pay");
    expect(back.status, back.stderr).toBe(0);
    expect(read("Caddyfile")).toBe(site());
    expect(read("loaded")).toBe(site());
    // Caddy's container holds the file by its inode.
    expect(statSync(file("Caddyfile")).ino).toBe(inode);
    expect(readdirSync(file("backups/cabinet"))).not.toHaveLength(0);
  });

  it("runs the cabinet of the shop's version, private to the shop's network", () => {
    const { file, put, read, run, to } = menu();
    const first = to("remnashop");
    const compose = read("remnashop-cabinet/docker-compose.yml");
    expect(compose).toContain("image: ghcr.io/remnashop/remnashop-cabinet:v1.2.1\n");
    expect(compose).toContain("name: shop-net\n");
    expect(compose).not.toContain("ports:");
    expect(read("remnashop-cabinet/.env")).toBe("API_URL=http://remnashop:5000\nCABINET_PROXY_SECRET=0123456789abcdef-secret\n");
    expect(statSync(file("remnashop-cabinet/.env")).mode & 0o777).toBe(0o600);
    expect(first.stdout + first.stderr + compose).not.toContain("0123456789abcdef-secret");

    put("shop-image", "ghcr.io/remnashop/remnashop:v1.2.2@sha256:abc");
    expect(run("cab_summary").stdout).toContain("RemnaShop v1.2.1, а магазин v1.2.2");
    expect(to("remnashop").status).toBe(0);
    expect(read("remnashop-cabinet/docker-compose.yml")).toContain("remnashop-cabinet:v1.2.2\n");
  });

  it("gives the previous cabinet back when the new one does not open", () => {
    for (const trouble of ["refuse-caddyfile", "broken-site"]) {
      const { put, read, to } = menu();
      put(trouble);
      const result = to("remnashop");
      expect(result.status, trouble).not.toBe(0);
      expect(result.stderr, trouble).toContain("Прежний кабинет возвращён");
      expect(read("Caddyfile"), trouble).toBe(site());
      expect(read("loaded"), trouble).toBe(site());
    }
  });

  it("does not touch the site when the cabinet itself does not answer, or on a no", () => {
    const { file, put, read, to } = menu();
    put("broken-cabinet");
    expect(to("remnashop").stderr).toContain("не получает ответа");
    expect(to("remnashop", "нет\n").status).toBe(0);
    expect(read("Caddyfile")).toBe(site());
    expect(existsSync(file("backups/cabinet"))).toBe(false);
  });

  it("asks the owner when the server cannot open its own address", () => {
    const { put, read, to } = menu();
    put("no-hairpin");
    expect(to("remnashop", "да\nнет\n").status).not.toBe(0);
    expect(read("loaded")).toBe(site());
    expect(to("remnashop", "да\nда\n").status).toBe(0);
    expect(read("loaded")).toContain("reverse_proxy remnashop-cabinet:80");
  });

  it("finishes a switch that was cut off before Caddy heard of it", () => {
    const { put, read, to } = menu();
    to("remnashop");
    put("loaded", site());
    expect(to("remnashop").status).toBe(0);
    expect(read("loaded")).toBe(read("Caddyfile"));
  });

  it("leaves another's container and the fork's shop alone", () => {
    const foreign = menu();
    foreign.put("cabinet-up"); foreign.put("cabinet-owner", "/srv/cabinet");
    expect(foreign.to("remnashop").stderr).toContain("не этим меню");
    expect(existsSync(foreign.file("remnashop-cabinet/.env"))).toBe(false);
    const fork = menu();
    fork.put("deploy/prod/.env", "APP_URL=https://pay.example.com\n");
    expect(fork.to("remnashop").stderr).toContain("после переезда");
  });

  it("does not let the move be rolled back under RemnaShop's cabinet", () => {
    const { put, run, to } = menu();
    to("remnashop");
    put("deploy/prod/move.env", "STAGE=8\n");
    expect(run("run_action mv_rollback").stderr).toContain("верните кабинет Clean Pay");
  });
});

describe("the cabinet's place in the Caddyfile", () => {
  const forward = (text: string) => {
    const { root, run } = menu(text);
    const result = run(`cab_caddy_forward "${root}/Caddyfile" pay.example.com clean-pay-app-1 4000 > "${root}/new" && cab_caddy_back "${root}/new"`);
    return { status: result.status, back: result.stdout, text: readFileSync(path.join(root, "new"), "utf8") };
  };

  it("keeps the owner's own proxy settings and the way to Clean Pay's health", () => {
    const own = "pay.example.com {\n\treverse_proxy 127.0.0.1:4000 { # app\n\t\theader_up X-Real-IP {remote_host}\n\t}\n}\n";
    const result = forward(own);
    expect(result.status).toBe(0);
    expect(result.back).toBe(own);
    expect(result.text).toContain("\treverse_proxy remnashop-cabinet:80 { # app\n\t\theader_up X-Real-IP {remote_host}\n\t}\n");
    expect(result.text).toMatch(/handle \/api\/health\* \{\n\s+reverse_proxy 127\.0\.0\.1:4000 \{/u);
  });

  it("sends the old addresses to their new places and never for good", () => {
    const { text } = forward(site("clean-pay-app-1:4000"));
    const redirects = text.split("\n").filter(line => line.trim().startsWith("redir "));
    for (const page of ["/cabinet", "/support", "/tariffs", "/referral", "/install", "/extend", "/notifications", "/gift", "/register"]) {
      expect(redirects.some(line => line.trim().startsWith(`redir ${page} `)), page).toBe(true);
    }
    expect(redirects.every(line => line.endsWith(" 302"))).toBe(true);
    expect(text).toContain("redir @menu_invite /?ref={re.menu_invite.1} 302");
    expect(text).toContain("not path /invite/friends");
  });

  it("leaves to the owner what it does not understand", () => {
    for (const text of [
      site().replace("pay.example.com", "other.example.com"),
      site("clean-pay:4000 clean-pay-2:4000"),
      site("/api/* clean-pay:4000"),
      site("other:4000"),
      site().replace("respond 404", "reverse_proxy clean-pay:4000"),
      "pay.example.com {\n  reverse_proxy clean-pay:4000\n",
    ]) expect(forward(text).status, text).not.toBe(0);
  });
});
