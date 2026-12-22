import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { dispatchNativeRenewal, type NativeRenewalIntent } from "../native-renewal-rehearsal";
import { dispatchNativeChange } from "../native-change-rehearsal";
import { makeNativeRenewalPostgresRehearsal } from "../native-renewal-postgres-rehearsal";
import { makeNativeChangePostgresRehearsal } from "../native-change-postgres-rehearsal";
import { isolatedSubscriptionLifecycle, type IsolatedCompletionProof } from "../native-subscription-lifecycle-rehearsal";

assert.equal(process.env.NODE_ENV,"test");
assert.equal(process.env.PGHOST,"127.0.0.1");
assert.equal(process.env.PGDATABASE,"cp_lifecycle");
const first = new pg.Pool({max:4,connectionTimeoutMillis:4000});
const second = new pg.Pool({max:4,connectionTimeoutMillis:4000});
const query = (pool: pg.Pool) => async (sql:string, params:readonly (string|number)[]) =>
  (await pool.query(sql,[...params])).rows;
const connector="synthetic-lifecycle";
const renew=isolatedSubscriptionLifecycle(makeNativeRenewalPostgresRehearsal(query(first),connector),query(first),connector,"RENEW");
const change=isolatedSubscriptionLifecycle(makeNativeChangePostgresRehearsal(query(second),connector),query(second),connector,"CHANGE");
const a: NativeRenewalIntent = {accountId:7,operationId:"11b40da9-e380-46ec-8d48-71226228f010",
  subscriptionId:4,planId:12,durationDays:30,amountMinor:1250,currency:"RUB",gateway:"YOOKASSA"};
const b = {...a,operationId:"11b40da9-e380-46ec-8d48-71226228f011",planId:13};
const uncertain = {...a,subscriptionId:8,operationId:"11b40da9-e380-46ec-8d48-71226228f012"};
const newRenew = {...a,operationId:"11b40da9-e380-46ec-8d48-71226228f019"};
const newChange = {...b,operationId:"11b40da9-e380-46ec-8d48-71226228f020"};
const certified: IsolatedCompletionProof = {
  accountId: a.accountId, subscriptionId: a.subscriptionId, kind: "RENEW", orderId: 87,
  payment: "PAID", entitlement: "APPLIED",
};
let calls = 0;
const provider = (kind:"RENEW"|"CHANGE",intent:NativeRenewalIntent,id:number) => ({
  async createOnce() {
    calls++;
    if (intent.subscriptionId===8) throw Error("synthetic transport lost receipt");
    return {order_id:id};
  },
  async readOwnOrder(owner:number,realId:number) {
    assert.equal(owner,intent.accountId);
    assert.equal(realId,id);
    return {id,plan_id:intent.planId,duration_days:30,currency:"RUB",gateway_type:"YOOKASSA",
      purchase_type:kind,target_subscription_id:intent.subscriptionId,status:"PENDING",final_price:"12.50"};
  },
});
try {
  const phase = process.argv[2];
  if (phase==="seed") {
    for (const ddl of ["native-order-dispatch","native-renewal-dispatch-lifecycle","native-change-dispatch-lifecycle","native-subscription-lifecycle"]) {
      await first.query(await readFile(new URL("./scripts/remnashop-v1/"+ddl+"-rehearsal.sql",import.meta.url),"utf8"));
    }
    assert.deepEqual(await dispatchNativeRenewal(a,renew.journal,provider("RENEW",a,87)),
      {kind:"order_confirmed",orderId:87,replayed:false});
    assert.deepEqual(await dispatchNativeChange(b,change.journal,provider("CHANGE",b,88)),{kind:"do_not_resend"});
    assert.equal(await renew.releaseApplied(a,{...certified,payment:"PENDING"}),false);
    assert.equal(await renew.releaseApplied(a,{...certified,entitlement:"MISSING"}),false);
    assert.equal(await renew.releaseApplied(a,{...certified,accountId:99}),false);
    assert.equal(await renew.releaseApplied(a,{...certified,subscriptionId:8}),false);
    assert.equal(await renew.releaseApplied(a,{...certified,orderId:88}),false);
    assert.deepEqual(await dispatchNativeRenewal(uncertain,renew.journal,provider("RENEW",uncertain,89)),{kind:"do_not_resend"});
    assert.equal(calls,2);
    console.log("PASS pending, wrong owner/target/order and paid without entitlement cannot rearm");
  } else {
    assert.equal(phase,"restart");
    const wrongKind = {...certified,kind:"CHANGE" as const};
    assert.equal(await renew.releaseApplied(a,wrongKind),false);
    assert.equal(await renew.releaseApplied(uncertain,{...certified,subscriptionId:8,orderId:89}),false);
    const settled = await Promise.all([renew.releaseApplied(a,certified),renew.releaseApplied(a,certified)]);
    assert.deepEqual(settled.sort(),[false,true]);
    const retained = (await first.query("SELECT order_id,state,applied_at FROM cleanpay_native_renewal_rehearsal.dispatch WHERE order_id=87")).rows;
    assert.equal(retained.length,1);
    assert.equal(retained[0].state,"ORDER_CONFIRMED");
    assert.ok(retained[0].applied_at instanceof Date);
    assert.deepEqual(await dispatchNativeRenewal(a,renew.journal,provider("RENEW",a,87)),
      {kind:"order_confirmed",orderId:87,replayed:true});
    assert.deepEqual(await dispatchNativeChange(b,change.journal,provider("CHANGE",b,88)),{kind:"do_not_resend"});
    assert.deepEqual(await dispatchNativeRenewal(uncertain,renew.journal,provider("RENEW",uncertain,89)),{kind:"do_not_resend"});
    assert.equal(calls,0);
    const contenders = await Promise.all([
      dispatchNativeRenewal(newRenew,renew.journal,provider("RENEW",newRenew,90)),
      dispatchNativeChange(newChange,change.journal,provider("CHANGE",newChange,91)),
    ]);
    assert.deepEqual(contenders.map(r=>r.kind).sort(),["do_not_resend","order_confirmed"]);
    assert.equal(calls,1);
    assert.equal(await renew.releaseApplied(a,certified),false);
    const rows = (await first.query(
      "SELECT target,state,count(*)::int AS n FROM cleanpay_subscription_lifecycle_rehearsal.attempt GROUP BY target,state ORDER BY target,state"
    )).rows;
    assert.deepEqual(rows,[{target:4,state:"active",n:1},{target:4,state:"applied",n:1},
      {target:4,state:"blocked",n:2},{target:8,state:"active",n:1}]);
    const firstChange = {...b,subscriptionId:17,operationId:"11b40da9-e380-46ec-8d48-71226228f021"};
    const subsequentRenew = {...a,subscriptionId:17,operationId:"11b40da9-e380-46ec-8d48-71226228f022"};
    assert.deepEqual(await dispatchNativeChange(firstChange,change.journal,provider("CHANGE",firstChange,93)),
      {kind:"order_confirmed",orderId:93,replayed:false});
    assert.equal(await change.releaseApplied(firstChange,{...certified,kind:"CHANGE",subscriptionId:17,orderId:93}),true);
    assert.deepEqual(await dispatchNativeRenewal(subsequentRenew,renew.journal,provider("RENEW",subsequentRenew,94)),
      {kind:"order_confirmed",orderId:94,replayed:false});
    assert.deepEqual(await dispatchNativeChange(firstChange,change.journal,provider("CHANGE",firstChange,93)),
      {kind:"order_confirmed",orderId:93,replayed:true});
    assert.equal(calls,3);
    console.log("PASS after restart: one verified release, old receipt replayed, losing key held, one legitimate next dispatch in each direction");
  }
} finally { await Promise.all([first.end(),second.end()]); }
