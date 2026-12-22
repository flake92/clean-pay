import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const schema = "cleanpay_native_order_rehearsal";
const sql = await readFile(new URL("./native-order-dispatch-rehearsal.sql", import.meta.url), "utf8");
const id = "11b40da9-e380-46ec-8d48-71226228f010";
const id2 = "b31299d2-e380-46ec-8d48-71226228f020";
const owner = "1cc95d03-e380-46ec-8d48-71226228f030";
const other = "75276d03-e380-46ec-8d48-71226228f040";
const actor = 17;
const connector = "fixture-native-v1";
const plan = 3;
let db;

beforeEach(async () => {
  db = new PGlite();
  await db.exec(sql);
});
afterEach(async () => {
  if (db) await db.close();
});

async function claim(operation = id, claimId = owner, account = actor, amount = 4310, provider = connector) {
  const { rows } = await db.query(
    "SELECT * FROM " + schema + ".claim($1,$2,$3,$4,$5,$6,$7,$8)",
    [provider, account, operation, claimId, plan, 30, amount, "RUB"],
  );
  return rows[0];
}
async function unknown(claimId = owner) {
  const { rows } = await db.query("SELECT " + schema + ".mark_unknown($1,$2,$3,$4) AS ok", [connector, actor, id, claimId]);
  return rows[0].ok;
}
async function confirm({ operation = id, claimId = owner, account = actor, amount = 4310, order = 88, provider = connector, receiptPlan = plan, days = 30, currency = "RUB" } = {}) {
  const { rows } = await db.query(
    "SELECT " + schema + ".confirm_direct_receipt($1,$2,$3,$4,$5,$6,$7,$8,$9) AS ok",
    [provider, account, operation, claimId, order, receiptPlan, days, amount, currency],
  );
  return rows[0].ok;
}

test("only one caller ever receives dispatch permission for one operation", async () => {
  const calls = await Promise.all([claim(), claim(id, other)]);
  assert.deepEqual(calls.map(x => x.decision).sort(), ["DISPATCH_ONCE", "DO_NOT_RESEND"]);
  assert.equal((await claim(id, other)).confirmed_order_id, null);
  const { rows } = await db.query("SELECT count(*)::int AS n FROM " + schema + ".dispatch");
  assert.equal(rows[0].n, 1);
});

test("unknown outcome cannot re-arm; a delayed receipt must use the original claim", async () => {
  await claim();
  assert.equal(await unknown(other), false);
  assert.equal(await unknown(), true);
  assert.equal((await claim(id, other)).decision, "DO_NOT_RESEND");
  assert.equal(await confirm({ claimId: other }), false);
  assert.equal(await confirm(), true);
  const result = await claim(id, other);
  assert.equal(result.decision, "ALREADY_CONFIRMED");
  assert.equal(String(result.confirmed_order_id), "88");
  assert.equal(await unknown(), false);
});

test("conflicting payload and different account cannot read another operation's result", async () => {
  await claim();
  assert.equal(await confirm(), true);
  const conflict = await claim(id, other, actor, 4311);
  assert.equal(conflict.decision, "REQUEST_CONFLICT");
  assert.equal(conflict.confirmed_order_id, null);
  assert.equal(await confirm({ account: 18 }), false);
  const different = await claim(id, other, 18);
  assert.equal(different.decision, "DISPATCH_ONCE");
  assert.equal(different.confirmed_order_id, null);
});

test("wrong currency, amount, plan, term, connector or absent receipt remains unbound", async () => {
  await claim();
  for (const mismatch of [{ amount: 4311 }, { currency: "USD" }, { receiptPlan: 4 }, { days: 31 }, { provider: "other-fixture" }, { order: null }]) {
    assert.equal(await confirm(mismatch), false);
  }
  assert.equal((await claim(id, other)).decision, "DO_NOT_RESEND");
});

test("one provider order cannot be assigned to two different operations", async () => {
  await claim();
  assert.equal(await confirm(), true);
  assert.equal((await claim(id2, other)).decision, "DISPATCH_ONCE");
  assert.equal(await confirm({ operation: id2, claimId: other }), false);
  assert.equal((await claim(id2, other)).decision, "DO_NOT_RESEND");
});

test("fresh operation keys are blocked for dispatching and unknown selections even after price changes", async () => {
  const race = await Promise.all([claim(), claim(id2, other)]);
  assert.deepEqual(race.map(row => row.decision), ["DISPATCH_ONCE", "DO_NOT_RESEND"]);
  assert.equal(await unknown(), true);
  assert.deepEqual(await claim(id2, other, actor, 8400), { decision: "DO_NOT_RESEND", confirmed_order_id: null });
  const { rows } = await db.query("SELECT count(*)::int AS n FROM " + schema + ".dispatch");
  assert.equal(rows[0].n, 1);
  assert.equal(await confirm(), true);
  assert.equal((await claim(id2, other, actor, 8400)).decision, "DISPATCH_ONCE");
});

test("an unresolved selection never reveals a different account or connector's order", async () => {
  await claim();
  await unknown();
  const routes = await Promise.all([claim(id, other, 18), claim(id2, id2, actor, 4310, "other-fixture")]);
  assert.deepEqual(routes.map(row => [row.decision, row.confirmed_order_id]), [
    ["DISPATCH_ONCE", null], ["DISPATCH_ONCE", null],
  ]);
});
