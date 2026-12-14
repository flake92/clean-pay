import {spawnSync} from "node:child_process";
const validationMode = process.argv[2] === "--validate-build-schema";
if (process.argv.length !== (validationMode ? 3 : 2)) process.exit(2);

if (validationMode) {
  // Build-only schema and platform-engine check. This URL is syntactically
  // valid but the validate command must never make a database connection.
  const validated = spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "validate"], {
    stdio: "inherit",
    shell: false,
    env: { ...process.env, DATABASE_URL: "postgresql://build:build@127.0.0.1:5432/build" },
  });
  if (validated.error) throw validated.error;
  process.exit(validated.status ?? 1);
}

for (const args of [["deploy/prod/validate-env.mjs"],["node_modules/prisma/build/index.js","migrate","deploy"]]) {
  const cmd=spawnSync(process.execPath,args,{stdio:"inherit",shell:false});
  if (cmd.error) throw cmd.error;
  if (cmd.status!==0) process.exit(cmd.status??1);
}
