import {spawnSync} from "node:child_process";

const validated = spawnSync(process.execPath, ["deploy/prod/validate-env.mjs"], {
  stdio: "inherit",
  shell: false,
});
if (validated.error) throw validated.error;
if (validated.status !== 0) process.exit(validated.status ?? 1);

delete process.env.CLEAN_PAY_INHERITED_NODE_OPTIONS;
await import("./application-drain-preload.cjs");
await import("../../server.js");
