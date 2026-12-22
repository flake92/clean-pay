import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const schema = "cleanpay_native_change_rehearsal";
const newSql = await readFile(new URL("./native-order-dispatch-rehearsal.sql", import.meta.url), "utf8");
const renewSql = await readFile(new URL("./native-renewal-dispatch-rehearsal.sql", import.meta.url), "utf8");
const sql = await readFile(new URL("./native-change-dispatch-rehearsal.sql", import.meta.url), "utf8");
const key = "11b40da9-e380-46ec-8d48-71226228f010";
const next = "b31299d2-e380-46ec-8d48-71226228f020";
const token = "1cc95d03-e380-46ec-8d48-71226228f030";
const other = "75276d03-e380-46ec-8d48-67226228f040";
const connector = "fixture-native-v1";
const defaults = { account: 3, operation: key, claim: token, target: 4, plan: 1, term: 30, minor: 500, order: 2, currency: "USD" };
let db;
beforeEach(async () => { db = new PGlite(); await db.exec(newSql); await db.exec(renewSql); await db.exec(sql); });
afterEach(async () => { if (db) await db.close(); });

async function claim(v = {}) {
  const x = { ...defaults, ...v };
  const { rows } = await db.query("SELECT * FROM " + schema + ".claim($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [connector,x.account,x.operation,x.claim,x.target,x.plan,x.term,x.minor,x.currency]);
  return rows[0];
}
async function resolve(v = {}) {
  const x = { ...defaults, ...v };
  const { rows } = await db.query("SELECT " + schema + ".confirm_direct_receipt($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS ok",
    [connector,x.account,x.operation,x.claim,x.order,x.target,x.plan,x.term,x.minor,x.currency]);
  return rows[0].ok;
}
test("a fresh key and changed terms cannot send another change for the target", async () => {
  const claims = await Promise.all([claim(), claim({operation:next,claim:other,minor:501,term:60,plan:3})]);
  assert.deepEqual(claims.map(x => x.decision).sort(), ["DISPATCH_ONCE","DO_NOT_RESEND"]);
  assert.equal((await db.query("SELECT " + schema + ".mark_unknown($1,$2,$3,$4) AS ok", [connector,3,key,token])).rows[0].ok, true);
  assert.deepEqual(await claim({operation:next,claim:other,minor:522}), {decision:"DO_NOT_RESEND",confirmed_order_id:null});
  assert.equal(await resolve(), true);
  assert.equal((await claim({operation:next,claim:other})).decision, "DO_NOT_RESEND");
  assert.equal((await claim({claim:other})).decision, "ALREADY_CONFIRMED");
});
test("receipt binds exact terms; a different account cannot retrieve it", async () => {
  await claim();
  for (const change of [{target:5},{term:31},{plan:2},{minor:501},{claim:other},{account:9},{currency:"RUB"},{order:null}]) {
    assert.equal(await resolve(change),false);
  }
  assert.equal(await resolve(),true);
  assert.deepEqual(await claim({account:9,claim:other}),{decision:"DO_NOT_RESEND",confirmed_order_id:null});
  assert.equal((await claim({target:5,claim:other})).decision,"REQUEST_CONFLICT");
  assert.equal((await claim({operation:next,target:5,claim:other})).decision,"DISPATCH_ONCE");
});
test("a frozen NEW operation key or NEW receipt cannot be reused as a change", async () => {
  await db.query("SELECT * FROM cleanpay_native_order_rehearsal.claim($1,3,$2,$3,1,30,500,'USD')",[connector,key,token]);
  await db.query("SELECT cleanpay_native_order_rehearsal.confirm_direct_receipt($1,3,$2,$3,1,1,30,500,'USD')",[connector,key,token]);
  assert.equal((await claim()).decision,"REQUEST_CONFLICT");
  assert.equal((await claim({operation:next,claim:other})).decision,"DISPATCH_ONCE");
  assert.equal(await resolve({operation:next,claim:other,order:1}),false);
  assert.equal(await resolve({operation:next,claim:other,order:2}),true);
});

test("frozen renewal key, target and direct receipt do not escape the change scope", async () => {
  await db.query("SELECT * FROM cleanpay_native_renewal_rehearsal.claim($1,3,$2,$3,4,1,30,500,'USD')",[connector,key,token]);
  await db.query("SELECT cleanpay_native_renewal_rehearsal.confirm_direct_receipt($1,3,$2,$3,1,4,1,30,500,'USD')",[connector,key,token]);
  assert.equal((await claim()).decision,"REQUEST_CONFLICT");
  assert.equal((await claim({operation:next,claim:other})).decision,"DO_NOT_RESEND");
  assert.equal((await claim({operation:next,claim:other,target:5})).decision,"DISPATCH_ONCE");
  assert.equal(await resolve({operation:next,claim:other,order:1,target:5}),false);
  assert.equal(await resolve({operation:next,claim:other,order:2,target:5}),true);
});
