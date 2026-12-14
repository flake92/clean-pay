#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  parseDatabaseRoleConfiguration,
  runDatabaseRoleProvisioning,
} from "./database-role-provision.mjs";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const prismaCli = fileURLToPath(
  new URL("../../node_modules/prisma/build/index.js", import.meta.url),
);

export function createPrismaMigrationStatusEnvironment(environment = process.env) {
  const configuration = parseDatabaseRoleConfiguration(environment);
  return Object.freeze({
    DATABASE_URL: configuration.bootstrap.raw,
    NEXT_TELEMETRY_DISABLED: "1",
    NODE_ENV: "production",
  });
}

export async function proveNoPendingPrismaMigrations({
  environment = process.env,
  execute = executePrismaMigrationStatus,
  verify = runDatabaseRoleProvisioning,
} = {}) {
  try {
    await verify({ environment, mode: "verify" });
    process.stderr.write("rollback_diagnostic stage=role_verified\n");
  } catch (error) {
    const code = typeof error?.code === "string" && /^[A-Z0-9]{5}$/.test(error.code)
      ? error.code : "none";
    const message = String(error?.message ?? "");
    const category = /connect|authentication|password|socket/i.test(message) ? "database_connection"
      : /privilege|role|policy|manifest|catalog|schema|migration/i.test(message) ? "role_or_catalog"
      : "other";
    process.stderr.write(`rollback_diagnostic stage=role_rejected category=${category} SQLSTATE=${code}\n`);
    throw error;
  }
  const childEnvironment = createPrismaMigrationStatusEnvironment(environment);
  try {
    await execute(childEnvironment, "baseline");
  } catch (baselineFailure) {
    let accountAvailable = false;
    try { userInfo(); accountAvailable = true; } catch { /* numeric container UID may have no passwd entry */ }
    process.stderr.write(`rollback_environment_ab user_entry=${accountAvailable?"yes":"no"}\n`);
    const home = mkdtempSync("/tmp/cleanpay-prisma-ab-");
    const trustedPath = "/nodejs/bin:/usr/bin:/bin";
    try {
      const variants = [
        ["home_only", { HOME: home }],
        ["path_only", { PATH: trustedPath }],
        ["home_and_path", { HOME: home, PATH: trustedPath }],
      ];
      for (const [variant, additions] of variants) {
        try {
          await execute(Object.freeze({ ...childEnvironment, ...additions }), variant);
          process.stderr.write(`rollback_environment_ab variant=${variant} status=passed\n`);
        } catch {
          process.stderr.write(`rollback_environment_ab variant=${variant} status=failed\n`);
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    // Report probes only. This diagnostic must not bypass the original gate.
    throw baselineFailure;
  }
}

function executePrismaMigrationStatus(environment, variant = "baseline") {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [prismaCli, "migrate", "status"], {
      cwd: repositoryRoot,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let captured = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { captured = (captured + chunk).slice(-65536); });
    }
    let settled = false;
    const forwardedSignals = ["SIGINT", "SIGTERM"];
    const forward = (signal) => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    const signalHandlers = new Map(
      forwardedSignals.map((signal) => [signal, () => forward(signal)]),
    );
    const cleanup = () => {
      for (const [signal, handler] of signalHandlers) process.off(signal, handler);
    };
    for (const [signal, handler] of signalHandlers) process.once(signal, handler);
    child.once("error", () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Prisma migration status process could not start."));
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0 && signal === null) resolve();
      else {
        const prismaCodes = [...new Set(captured.match(/\bP[0-9]{4}\b/g) ?? [])].slice(0, 8);
        const type = /uv_os_homedir|homedir|Could not determine (the )?home directory|HOME is not set/i.test(captured)
          ? "home_unavailable" : /uv_os_get_passwd|getpwuid|userInfo/i.test(captured)
          ? "user_entry_unavailable" : /cannot find module|ERR_MODULE_NOT_FOUND|export condition/i.test(captured)
          ? "module_resolution" : /schema engine|engine binary|libssl|error while loading shared libraries/i.test(captured)
          ? "engine_start" : /self.signed certificate|unable to verify|UNABLE_TO_VERIFY_LEAF_SIGNATURE/i.test(captured)
          ? "tls_certificate" : /not yet been applied|histories diverge|not in local migrations/i.test(captured)
          ? "migration_history" : /EACCES|EROFS|permission denied|read-only file system/i.test(captured)
          ? "filesystem_permissions" : /failed|error/i.test(captured) ? "reported_error" : "no_public_category";
        const codes = [...new Set(captured.match(/\b(?:ENOENT|ENOTFOUND|EACCES|EROFS|ERR_[A-Z_]+|EAI_AGAIN|ECONNREFUSED|ECONNRESET)\b/g) ?? [])]
          .filter((code)=>code.length<40).slice(0,8);
        process.stderr.write(`rollback_diagnostic stage=prisma_rejected variant=${variant} exit=${Number.isInteger(code)?code:"none"} category=${type} prisma_codes=${prismaCodes.join(",")||"none"} runtime_codes=${codes.join(",")||"none"}\n`);
        reject(new Error("Prisma migration status did not pass."));
      }
    });
  });
}

const invokedPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : null;
if (invokedPath === import.meta.url) {
  if (
    process.argv.length !== 4
    || process.argv[2] !== "migrate"
    || process.argv[3] !== "status"
  ) {
    process.stderr.write("Prisma migration status invocation is invalid.\n");
    process.exitCode = 1;
  } else {
    proveNoPendingPrismaMigrations().catch(() => {
      process.stderr.write("Prisma migration status verification failed.\n");
      process.exitCode = 1;
    });
  }
}
