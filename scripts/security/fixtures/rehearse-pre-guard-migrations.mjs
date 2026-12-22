import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, lstatSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const EXCLUDED_GUARD = "20260825230000_guard_retention_mutations";

export function preparePreGuardSnapshot(app, partial) {
  function source(...parts) {
    return join(app, ...parts);
  }
  const guard = source("prisma", "migrations", EXCLUDED_GUARD);
  if (!lstatSync(guard).isDirectory() || !lstatSync(join(guard, "migration.sql")).isFile()) {
    throw new Error("reviewed guard migration directory is absent");
  }
  cpSync(source("prisma"), join(partial, "prisma"), {
    recursive: true,
    errorOnExist: true,
    force: false,
  });
  copyFileSync(source("prisma.config.ts"), join(partial, "prisma.config.ts"));
  symlinkSync(source("node_modules"), join(partial, "node_modules"), "dir");
  rmSync(join(partial, "prisma", "migrations", EXCLUDED_GUARD), { recursive: true });
}

function run() {
  const app = "/app";
  function node(args, cwd = app) {
    const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit", shell: false });
    if (result.error) throw result.error;
    return result.status ?? 1;
  }
  const validation = node(["deploy/prod/validate-env.mjs"]);
  if (validation !== 0) return validation;

  const partial = mkdtempSync("/tmp/clean-pay-pre-guard-");
  try {
    preparePreGuardSnapshot(app, partial);
    return node([
      join(app, "node_modules", "prisma", "build", "index.js"),
      "migrate", "deploy", "--schema", "prisma/schema.prisma",
    ], partial);
  } finally {
    rmSync(partial, { force: true, recursive: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run();
}
