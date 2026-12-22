import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";

export function verifyKernelStatus(status, uid, gid) {
  if (uid!==1001 || gid!==1001) throw Error("Unexpected runtime identity");
  for (const field of ["CapInh","CapPrm","CapEff","CapBnd","CapAmb"]) {
    if (!new RegExp("^"+field+":\\s+0+$","m").test(status)) throw Error("Nonzero or absent "+field);
  }
  for(const [field,value] of [["NoNewPrivs",1],["Seccomp",2]]) {
    if(!new RegExp("^"+field+":\\s+"+value+"$","m").test(status)) throw Error("Unexpected "+field);
  }
}

export function verifyReadOnly(path) {
  let scratch;
  try { scratch=mkdtempSync(join(path,"cleanpay-rootfs-probe-")); }
  catch(err) { if(err.code==="EROFS") return; throw err; }
  finally { if(scratch) rmSync(scratch,{recursive:true}); }
  throw Error("Root filesystem unexpectedly accepted a write");
}

export function verifyWritable(path) {
  const temp=mkdtempSync(join(path,"cleanpay-tmpfs-probe-"));
  rmSync(temp,{recursive:true});
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [,,target]=process.argv;
  if(!["app","migration","worker"].includes(target)) process.exit(2);
  verifyKernelStatus(readFileSync("/proc/self/status","utf8"),process.getuid(),process.getgid());
  verifyReadOnly("/app");
  verifyWritable("/tmp");
  if(target==="app") verifyWritable("/app/.next/cache");
  console.log("runtime kernel and write checks passed");
}
