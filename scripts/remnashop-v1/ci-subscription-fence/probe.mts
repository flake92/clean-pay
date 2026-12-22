import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { dispatchNativeRenewal, type NativeRenewalIntent } from "../native-renewal-rehearsal";
import { dispatchNativeChange } from "../native-change-rehearsal";
import { makeNativeRenewalPostgresRehearsal } from "../native-renewal-postgres-rehearsal";
import { makeNativeChangePostgresRehearsal } from "../native-change-postgres-rehearsal";
import { fenceNativeSubscriptionRehearsal } from "../native-subscription-fence-rehearsal";

assert.equal(process.env.NODE_ENV,"test");
assert.equal(process.env.PGHOST,"127.0.0.1");
assert.equal(process.env.PGDATABASE,"cp_fence");
const first = new pg.Pool({max:4,connectionTimeoutMillis:4000});
const second = new pg.Pool({max:4,connectionTimeoutMillis:4000});
const query = (pool: pg.Pool) => async (sql:string, params:readonly (string|number)[]) =>
  (await pool.query(sql,[...params])).rows;
const connector="synthetic-fence";
const renew=fenceNativeSubscriptionRehearsal(makeNativeRenewalPostgresRehearsal(query(first),connector),query(first),connector,"RENEW");
const change=fenceNativeSubscriptionRehearsal(makeNativeChangePostgresRehearsal(query(second),connector),query(second),connector,"CHANGE");
const a: NativeRenewalIntent = {accountId:7,operationId:"11b40da9-e380-46ec-8d48-71226228f010",
  subscriptionId:4,planId:12,durationDays:30,amountMinor:1250,currency:"RUB",gateway:"YOOKASSA"};
const b = {...a,operationId:"11b40da9-e380-46ec-8d48-71226228f011",planId:13};
const uncertain = {...a,subscriptionId:8,operationId:"11b40da9-e380-46ec-8d48-71226228f012"};
const planChangeFirst = {...b,subscriptionId:14,operationId:"11b40da9-e380-46ec-8d48-71226228f014"};
const lateRenew = {...a,subscriptionId:14,operationId:"11b40da9-e380-46ec-8d48-71226228f015"};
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
    for (const ddl of ["native-order-dispatch","native-renewal-dispatch","native-change-dispatch","native-subscription-fence"]) {
      await first.query(await readFile(new URL("./scripts/remnashop-v1/"+ddl+"-rehearsal.sql",import.meta.url),"utf8"));
    }
    const race=await Promise.all([
      dispatchNativeRenewal(a,renew,provider("RENEW",a,87)),
      dispatchNativeChange(b,change,provider("CHANGE",b,88)),
    ]);
    assert.deepEqual(race.map(r=>r.kind).sort(),["do_not_resend","order_confirmed"]);
    assert.equal(calls,1);
    assert.deepEqual(await dispatchNativeRenewal(uncertain,renew,provider("RENEW",uncertain,89)),{kind:"do_not_resend"});
    assert.equal(calls,2);
    assert.deepEqual(await dispatchNativeChange(planChangeFirst,change,provider("CHANGE",planChangeFirst,91)),
      {kind:"order_confirmed",orderId:91,replayed:false});
    assert.deepEqual(await dispatchNativeRenewal(lateRenew,renew,provider("RENEW",lateRenew,92)),{kind:"do_not_resend"});
    assert.equal(calls,3);
    console.log("PASS concurrent RENEW and CHANGE: one request. Separate CHANGE-first blocks RENEW, and a lost receipt remains fenced.");
  } else {
    assert.equal(phase,"restart");
    const rows=(await first.query("SELECT target_subscription_id, kind FROM cleanpay_subscription_fence_rehearsal.reservation ORDER BY target_subscription_id")).rows;
    assert.equal(rows.length,3);
    assert.equal(rows[0].target_subscription_id,4);
    assert.equal(rows[1].target_subscription_id,8);
    assert.deepEqual(rows[2],{target_subscription_id:14,kind:"CHANGE"});
    const results=await Promise.all([
      dispatchNativeRenewal(a,renew,provider("RENEW",a,87)),
      dispatchNativeChange(b,change,provider("CHANGE",b,88)),
    ]);
    const winners=results.filter(x=>x.kind==="order_confirmed");
    assert.equal(winners.length,1);
    assert.deepEqual(winners[0],{kind:"order_confirmed",orderId:rows[0].kind==="RENEW"?87:88,replayed:true});
    const switchIntent={...uncertain,operationId:"11b40da9-e380-46ec-8d48-71226228f013"};
    assert.deepEqual(await dispatchNativeChange(switchIntent,change,provider("CHANGE",switchIntent,90)),{kind:"do_not_resend"});
    assert.deepEqual(await dispatchNativeRenewal(uncertain,renew,provider("RENEW",uncertain,89)),{kind:"do_not_resend"});
    assert.deepEqual(await dispatchNativeRenewal(lateRenew,renew,provider("RENEW",lateRenew,92)),{kind:"do_not_resend"});
    assert.equal(calls,0);
    console.log("PASS after separate Node and PostgreSQL restart: winning order replays, competing action and uncertain outcome do not dispatch.");
  }
} finally { await Promise.all([first.end(),second.end()]); }
