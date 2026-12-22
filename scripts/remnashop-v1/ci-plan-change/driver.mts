import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { nativeChangeHttpRehearsal } from "../native-change-http-rehearsal";
import { makeNativeChangePostgresRehearsal } from "../native-change-postgres-rehearsal";

if (process.env.NODE_ENV !== "test" || process.env.DATABASE_HOST !== "127.0.0.1"
  || process.env.DATABASE_NAME !== "postgres") throw Error("Isolated change fixture only");
const mode = process.argv[2];
if (!["first", "repeat"].includes(mode)) throw Error("Bad fixture mode");
const secret = process.env.CLEANPAY_FIXTURE_ROLE_PASSWORD ?? "";
if (!/^[a-f0-9]{64}$/u.test(secret)) throw Error("Missing isolated role password");
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]();
const read = async () => {
  const item = await input.next();
  if (item.done) throw Error("ASGI bridge unexpectedly ended");
  return JSON.parse(item.value);
};
const emit = (value: object) => process.stdout.write(JSON.stringify(value) + "\n");
const { accountId, accessToken, planId, priceMinor, subscriptionId } = await read();
const common = {host:"127.0.0.1",port:Number(process.env.DATABASE_PORT),database:"postgres",max:2,connectionTimeoutMillis:2500};
if (mode === "first") {
  const bootstrap = new pg.Pool({...common,user:process.env.DATABASE_USER,password:process.env.DATABASE_PASSWORD});
  try {
    for (const suffix of ["order","renewal","change"]) {
      await bootstrap.query(await readFile(new URL("./scripts/remnashop-v1/native-" + suffix + "-dispatch-rehearsal.sql",import.meta.url), "utf8"));
    }
    await bootstrap.query("CREATE ROLE cleanpay_change_fixture LOGIN PASSWORD '" + secret + "'");
    for (const schema of ["cleanpay_native_order_rehearsal","cleanpay_native_renewal_rehearsal","cleanpay_native_change_rehearsal"]) {
      await bootstrap.query("GRANT USAGE ON SCHEMA " + schema + " TO cleanpay_change_fixture");
      await bootstrap.query("REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA " + schema + " FROM PUBLIC");
      await bootstrap.query("GRANT SELECT ON " + schema + ".dispatch TO cleanpay_change_fixture");
    }
    await bootstrap.query("GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA cleanpay_native_change_rehearsal TO cleanpay_change_fixture");
    await bootstrap.query("GRANT INSERT, UPDATE ON cleanpay_native_change_rehearsal.dispatch TO cleanpay_change_fixture");
  } finally { await bootstrap.end(); }
}
const pool = new pg.Pool({...common,user:"cleanpay_change_fixture",password:secret});
try {
  const who = (await pool.query("SELECT current_user AS role, rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user")).rows[0];
  if (who?.role !== "cleanpay_change_fixture" || who.rolsuper !== false) throw Error("Wrong fixture database role");
  const journal = makeNativeChangePostgresRehearsal(async (sql, values) => (await pool.query(sql,[...values])).rows,"github-synthetic");
  const origin = "https://127.0.0.1:51801";
  const request = new Request(origin + "/rehearsal", {method:"POST",
    headers:{"content-type":"application/json",origin},
    body:JSON.stringify({operation_id:"11b40da9-e380-46ec-8d48-71226228f010", plan_id:planId,
      duration_days:30, approved_price_minor:priceMinor, subscription_id:subscriptionId})});
  let dispatchCount = 0;
  const response = await nativeChangeHttpRehearsal(request, {
    profile:{currency:"RUB",gateway:"YOOKASSA"},
    authorize:async () => ({userId:accountId,accessToken}),
    isCurrent:async (_, session) => session.userId===accountId && session.accessToken===accessToken,
    validateSource:r => r.headers.get("origin")===origin,
    async send(path, token, init) {
      if (token !== accessToken || !path.startsWith("/api/v1/") || path.startsWith("//")) throw Error("Wrong local fixture");
      if (path === "/api/v1/checkout" && init.method === "POST") dispatchCount++;
      emit({kind:"request",method:init.method,path,body:init.body});
      const data = await read();
      return new Response(data.body,{status:data.status});
    },
    journal, findOperation:journal.findOperation,
  });
  emit({kind:"result",status:response.status,body:await response.json(),dispatchCount});
} finally { await pool.end(); input.return?.(); }
