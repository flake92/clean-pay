import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { classifyGiftLifecycle, inspectGiftLifecycle } from './inspect-gift-lifecycle.mjs';

const key='ff165994-3742-405f-b221-62d99d6ff3bf', now='2026-12-11T13:00:00.000000Z';
const expires='2027-01-01T00:00:00.000000Z', claimed='2026-12-10T00:00:00.000000Z';
const payment={id:55302,user_id:18166,payment_id:key,gift_anonymous:true,is_test:false,status:'COMPLETED',fulfillment_status:'SUCCEEDED'};
const code={id:55301,gift_payment_id:key,gift_buyer_id:18166,gift_anonymous:false,is_active:true,reward_type:'SUBSCRIPTION',
  max_activations:1,is_reusable:false,has_plan:true,expires_at:expires};

test('a clean unused code stays a migration blocker and reveals neither code nor buyer', () => {
  const result=classifyGiftLifecycle([payment],[{...code,code:'do-not-show-fixture'}],[],{asOf:now});
  assert.equal(result.result,'blocked');
  assert.equal(result.counts.unusedWithinDeadline,1);
  assert.equal(result.counts.historicalPrivacyFlagDifferences,1);
  assert.deepEqual(result.blockers,{'gift-compatibility-required-before-cutover':1});
  assert.doesNotMatch(JSON.stringify(result),/ff165994|18166|do-not-show/);
});

test('a claim does not prove a grant and duplicate claims are detected', () => {
  const result=classifyGiftLifecycle([payment],[code],[{promocode_id:55301,claim_count:2,first_claim_at:claimed}],{asOf:now});
  assert.equal(result.counts.claimedNeedsPanelReconciliation,1);
  assert.equal(result.blockers['multiple-claims-on-single-use-gift'],1);
  assert.equal(result.blockers['gift-claim-is-not-entitlement-proof'],1);
});

test('refunded issuance, buyer mismatch and active claims outside time are not silently cleaned', () => {
  const refund=classifyGiftLifecycle([{...payment,status:'REFUNDED'}],[{...code,gift_buyer_id:null}],[],{asOf:now});
  assert.equal(refund.blockers['non-paid-gift-has-issuance-evidence'],1);
  assert.equal(refund.blockers['gift-buyer-missing-or-mismatched'],1);
  const claims=classifyGiftLifecycle([payment],[code],[{promocode_id:55301,claim_count:1,first_claim_at:expires}],{asOf:now});
  assert.equal(claims.blockers['gift-claim-outside-valid-time'],1);
});

test('SQL audits a 0064 fixture under read-only isolation without selecting the code or recipient', async t => {
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(`
    CREATE TABLE public.alembic_version(version_num text);
    INSERT INTO public.alembic_version VALUES ('0064');
    CREATE TABLE public.transactions(id int,user_id int,payment_id uuid,status text,fulfillment_status text,
      purchase_type text,gift_anonymous boolean,is_test boolean);
    CREATE TABLE public.promocodes(id int,gift_payment_id uuid,gift_buyer_id int,gift_anonymous boolean,is_active boolean,
      reward_type text,max_activations int,is_reusable boolean,plan_snapshot jsonb,expires_at timestamptz,code text);
    CREATE TABLE public.promocode_activations(promocode_id int,user_id int,activated_at timestamptz);
    INSERT INTO public.transactions VALUES (55302,18166,'${key}','COMPLETED','SUCCEEDED','GIFT',true,false);
    INSERT INTO public.promocodes VALUES (55301,'${key}',18166,false,true,'SUBSCRIPTION',1,false,'{}','${expires}','do-not-show-fixture');
    INSERT INTO public.promocode_activations VALUES (55301,18177,'${claimed}');
  `);
  const queried=[];
  const result=await inspectGiftLifecycle({async query(sql,params){
    queried.push(sql.trim());
    if (sql.trim() === 'SET LOCAL row_security = off') {
      assert.equal((await db.query('SHOW transaction_read_only')).rows[0].transaction_read_only,'on');
    }
    const result=await db.query(sql,params);
    assert.ok(result.rows.every(row=>!Object.hasOwn(row,'code')));
    return result;
  }},{asOf:now});
  assert.equal(result.counts.claimedNeedsPanelReconciliation,1);
  const claimSql=queried.find(sql=>sql.includes('min(activated_at)'));
  assert.doesNotMatch(claimSql,/user_id|recipient/i);
  assert.doesNotMatch(JSON.stringify(result),/18177|18166|do-not-show|ff165994/);
  assert.equal(queried.at(-1),'ROLLBACK');
  await db.exec("UPDATE public.alembic_version SET version_num='1058'");
  assert.deepEqual((await inspectGiftLifecycle(db,{asOf:now})).blockers,{'expected-gift-source-0064':1});
});

test('legacy null expiry is usable at the snapshot but never enables cutover', () => {
  const neverExpires={...code,expires_at:null};
  const unused=classifyGiftLifecycle([payment],[neverExpires],[],{asOf:now});
  assert.equal(unused.counts.unusedWithinDeadline,1);
  assert.deepEqual(unused.blockers,{'gift-compatibility-required-before-cutover':1});
  assert.equal(classifyGiftLifecycle([payment],[{...neverExpires,is_active:false}],[],{asOf:now}).counts.unavailableWithoutClaim,1);
  const old=classifyGiftLifecycle([payment],[neverExpires],[{promocode_id:code.id,claim_count:1,first_claim_at:claimed}],{asOf:now});
  assert.equal(old.blockers['gift-claim-is-not-entitlement-proof'],1);
  assert.equal(old.blockers['gift-claim-outside-valid-time'],undefined);
  const future=classifyGiftLifecycle([payment],[neverExpires],[{promocode_id:code.id,claim_count:1,first_claim_at:expires}],{asOf:now});
  assert.equal(future.blockers['gift-claim-outside-valid-time'],1);
  assert.equal(classifyGiftLifecycle([payment],[{...code,expires_at:undefined}],[],{asOf:now}).blockers['invalid-single-use-gift-code-shape'],1);
});