import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import { PRODUCTION_ROLE_ENVIRONMENT_NAMES } from "../../../deploy/prod/role-env.mjs";

const secret = "v1-proxy-secret-7Vr3Nm8Wp2Kq5Xs9";
const preflight = readFileSync("deploy/prod/prepare-remnashop-rollout.sh", "utf8");

/** Runs the check against a docker that answers for the container. */
function check(answer: string, phase = "check", running = "true") {
  const root = mkdtempSync(path.join(tmpdir(), "remnashop-v1-rollout-"));
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, ".env"), `CLEAN_PAY_REMNASHOP_API=v1\nCLEAN_PAY_V1_PROXY_SECRET=${secret}\n`);
  const docker = path.join(root, "bin/docker");
  writeFileSync(docker, `#!/bin/sh
echo "$*" >> "${root}/calls"
case "$1" in inspect) echo ${running};; exec) cat > "${root}/stdin"; echo ${answer};; esac
`);
  chmodSync(docker, 0o755);
  const result = spawnSync("sh", ["deploy/prod/prepare-remnashop-rollout.sh", path.join(root, ".env"), phase], {
    encoding: "utf8", env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
  });
  return { ...result, calls: readFileSync(path.join(root, "calls"), "utf8"), read: () => readFileSync(path.join(root, "stdin"), "utf8") };
}

it.each(["check", "finalize"])("asks RemnaShop 1.2 for its own contract, never the fork schema (%s)", phase => {
  const result = check("ok", phase);
  expect(result.status, result.stderr).toBe(0);
  expect(result.calls).not.toMatch(/psql|v1\/public/u);
  expect(result.calls).not.toContain(secret);
  expect(result.read()).toBe(secret);
});

it.each([["secret", "CABINET_PROXY_SECRET"], ["domain", "CABINET_DOMAIN"], ["404", "404"]])("stops on %s", (answer, message) => {
  const result = check(answer);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
});

it("stops when the shop is down and leaves the fork path in place", () => {
  expect(check("ok", "check", "false").status).toBe(1);
  expect(preflight).toContain("probe_notification_preferences_contract");
});

it("hands the switch to the application only", () => {
  for (const [role, names] of Object.entries(PRODUCTION_ROLE_ENVIRONMENT_NAMES)) {
    const v1 = (names as readonly string[]).filter(name => name.startsWith("CLEAN_PAY_V1_") || name === "CLEAN_PAY_REMNASHOP_API");
    expect(v1).toEqual(role === "application" ? ["CLEAN_PAY_REMNASHOP_API", "CLEAN_PAY_V1_API_ORIGIN", "CLEAN_PAY_V1_PROXY_SECRET"] : []);
  }
});
