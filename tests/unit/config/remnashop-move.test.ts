import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const script = path.resolve("scripts/remnashop-v1/move/move.sh");

/** A docker that records what the move asks of it. */
function stand(failing = "") {
  const root = mkdtempSync(path.join(tmpdir(), "remnashop-move-"));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  mkdirSync(path.join(root, "stack"));
  writeFileSync(path.join(root, "stack/docker-compose.yml"), "");
  writeFileSync(path.join(root, "stack/.env"), "DATABASE_NAME=remnashop_v1\n");
  const docker = path.join(bin, "docker");
  writeFileSync(docker, `#!/bin/bash
echo "$*" | tr '\\n' ' ' >> "${root}/calls"; echo >> "${root}/calls"
[[ -n "${failing}" && "$*" == *"${failing}"* ]] && exit 1
case "$*" in *pg_dump*) echo dump;; *"SELECT count"*) echo 0;; *) [[ $1 == exec ]] && cat >/dev/null;; esac
exit 0
`);
  chmodSync(docker, 0o755);
  const run = (env: Record<string, string> = {}, command = "run", input = "") => spawnSync("bash", [script, command], {
    encoding: "utf8", input,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, MOVE_STACK_DIR: path.join(root, "stack"),
      MOVE_BACKUP_DIR: path.join(root, "backups"), ...env },
  });
  return { run, calls: () => readFileSync(path.join(root, "calls"), "utf8") };
}

it("dumps, bridges, migrates and compares in that order without writing to the original", () => {
  const { run, calls } = stand();
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  const order = ["pg_dump", "CREATE DATABASE", "pg_restore", "legacy_guard"].map(part => calls().indexOf(part));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order).not.toContain(-1);
  const original = calls().split("\n").filter(line => / -d remnashop( |$)/u.test(line));
  expect(original).toHaveLength(1);
  expect(original[0]).toContain("pg_dump");
});

it.each(["pg_dump", "pg_restore", "legacy_guard"])("stops at a failed %s", (step) => {
  const { run, calls } = stand(step);
  expect(run().status).not.toBe(0);
  expect(calls().trimEnd().split("\n").at(-1)).toContain(step);
});

it("changes nothing when the new shop cannot reach the database", () => {
  const { run, calls } = stand("create_connection");
  expect(run().stderr).toContain("cannot reach the database");
  expect(calls()).not.toMatch(/pg_dump|CREATE DATABASE/u);
});

it("refuses a stack that would open the original database and unsafe names", () => {
  expect(stand().run({ MOVE_TARGET_DB: "other" }).stderr).toContain("DATABASE_NAME=other");
  expect(stand().run({ MOVE_TARGET_DB: "remnashop" }).stderr).toContain("must differ");
  expect(stand().run({ MOVE_TARGET_DB: 'x"; DROP' }).stderr).toContain("unsupported name");
  expect(stand().run({ MOVE_ACCEPT: "a'; DROP" }).stderr).toContain("MOVE_ACCEPT");
});

it("keeps the bridge transactional and guarded", () => {
  const sql = readFileSync("scripts/remnashop-v1/move/bridge-0064.sql", "utf8");
  expect(sql.match(/^BEGIN;$/gmu)).toHaveLength(1);
  expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
  expect(sql).toMatch(/IS DISTINCT FROM '[0-9a-f]{32}'/u);
  expect(sql.indexOf("BRIDGE_BLOCKED")).toBeLessThan(sql.indexOf("DROP TABLE"));
});

it("names the accounts whose e-mail would open an empty cabinet", () => {
  const { run, calls } = stand();
  expect(run({}, "accounts").stderr).toContain("CLEANPAY_DB_CONTAINER");
  const script = readFileSync("scripts/remnashop-v1/move/move.sh", "utf8");
  const accounts = script.slice(script.indexOf("  accounts)"), script.indexOf("  emails)"));
  expect(accounts).toContain("CREATE TEMP TABLE");
  expect(accounts).not.toMatch(/\b(UPDATE|DELETE|DROP|INSERT)\b/u);
  // The stand has no moved database: nothing may be read from CleanPay before that is known.
  expect(run({ CLEANPAY_DB_CONTAINER: "clean" }, "accounts").stderr).toContain("run the move first");
  expect(calls()).not.toContain("WebUser");
});

it("registers the owner from inside the shop and never shows the password", () => {
  const { run, calls } = stand();
  const answers = (again: string) => run({}, "owner", `boss\nSecretPassword123\n${again}\n`);
  expect(answers("other").stderr).toContain("the passwords differ");
  const done = answers("SecretPassword123");
  expect(done.status).toBe(0);
  expect(calls()).toContain("compose exec -T remnashop python");
  expect(calls() + done.stdout + done.stderr).not.toContain("SecretPassword123");
  expect(stand("compose exec").run({}, "owner", "boss\na\na\n").stderr).toContain("the owner was not registered");
});
