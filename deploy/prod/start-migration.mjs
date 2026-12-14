import {spawnSync} from "node:child_process";
for (const args of [["deploy/prod/validate-env.mjs"],["node_modules/prisma/build/index.js","migrate","deploy"]]) {
  const cmd=spawnSync(process.execPath,args,{stdio:"inherit",shell:false});
  if (cmd.error) throw cmd.error;
  if (cmd.status!==0) process.exit(cmd.status??1);
}
