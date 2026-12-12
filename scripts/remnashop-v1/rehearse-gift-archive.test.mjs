import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { planGiftArchive, rehearseGiftArchive } from './rehearse-gift-archive.mjs';

const key='03b1326b-1ac0-42f8-be14-dd661e50a08e';
const now='2026-12-11T13:00:00.000000Z', expires='2027-01-01T00:00:00.123456Z', claimed='2026-12-10T00:00:00.123457Z';
const payment={id:55302,user_id:18166,payment_id:key,gift_anonymous:true,is_test:false,status:'COMPLETED',fulfillment_status:'SUCCEEDED'};
const code={id:55301,gift_payment_id:key,gift_buyer_id:18166,gift_anonymous:false,is_active:true,reward_type:'SUBSCRIPTION',
  max_activations:1,is_reusable:false,has_plan:true,expires_at:expires};

function one(claims=[]) {return {payments:[payment],codes:[code],claims};}
async function fixture(t) {
  const db=new PGlite(); t.after(()=>db.close());
  await db.exec(`
    CREATE SCHEMA legacy;
    CREATE TABLE legacy.alembic_version(version_num text);
    CREATE TABLE public.alembic_version(version_num text);
    INSERT INTO legacy.alembic_version VALUES ('0064');
    INSERT INTO public.alembic_version VALUES ('1058');
    CREATE TABLE legacy.transactions(id int,user_id int,payment_id uuid,status text,fulfillment_status text,
      purchase_type text,gift_anonymous boolean,is_test boolean);
    CREATE TABLE legacy.promocodes(id int,gift_payment_id uuid,gift_buyer_id int,gift_anonymous boolean,is_active boolean,
      reward_type text,max_activations int,is_reusable boolean,plan_snapshot jsonb,expires_at timestamptz,code text);
    CREATE TABLE legacy.promocode_activations(promocode_id int,user_id int,activated_at timestamptz);
    CREATE TABLE public.promocodes(id int,code text);
    CREATE TABLE public.promocode_activations(promocode_id int,user_id int);
    INSERT INTO legacy.transactions VALUES (55302,18166,'${key}','COMPLETED','SUCCEEDED','GIFT',true,false);
    INSERT INTO legacy.promocodes VALUES (55301,'${key}',18166,false,true,'SUBSCRIPTION',1,false,'{}','${expires}','do-not-load-fixture');
    INSERT INTO legacy.promocode_activations VALUES (55301,18177,'${claimed}');
    INSERT INTO public.promocodes VALUES (7,'existing-non-gift');
  `);
  return db;
}

test('retains historic flags privately while all recipients remain unable to see buyer or redeem',()=>{
  const ready=planGiftArchive(one(),{asOf:now});
  assert.equal(ready.rows[0].state,'UNUSED_AT_SNAPSHOT');
  assert.equal(ready.rows[0].recipient_buyer_visible,false);
  assert.equal(ready.rows[0].redeemable,false);
  assert.equal(ready.rows[0].source_payment_anonymous_flag,true);
  assert.equal(ready.rows[0].source_code_anonymous_flag,false);
  assert.equal(planGiftArchive(one(),{asOf:expires}).rows[0].state,'UNAVAILABLE_AT_SNAPSHOT');
  const held=planGiftArchive(one([{promocode_id:55301,claim_count:1,first_claim_at:claimed}]),{asOf:now});
  assert.equal(held.rows[0].state,'CLAIM_UNCONFIRMED');
  assert.equal(held.rows[0].first_claim_at,claimed);
  assert.doesNotMatch(JSON.stringify(held.report),/03b1326b|18166|55301/);
});

test('rejects duplicate claims, mismatched buyer and post-expiry claim without partial archival',()=>{
  const v=one([{promocode_id:55301,claim_count:2,first_claim_at:claimed}]);
  const duplicate=planGiftArchive(v,{asOf:now});
  assert.equal(duplicate.rows,null);
  assert.equal(duplicate.report.blockers['multiple-claims-on-single-use-gift'],1);
  v.claims[0]={promocode_id:55301,claim_count:1,first_claim_at:'2027-01-02T00:00:00.000000Z'};
  v.codes=[{...code,gift_buyer_id:18168}];
  const mismatch=planGiftArchive(v,{asOf:now});
  assert.equal(mismatch.rows,null);
  assert.equal(mismatch.report.blockers['gift-buyer-missing-or-mismatched'],1);
  assert.equal(mismatch.report.blockers['gift-claim-outside-valid-time'],1);
});

test('rehearses exact temporary history without any public write or loading codes/recipients',async t=>{
  const db=await fixture(t); let inner;
  const calls=[];
  const result=await rehearseGiftArchive({async query(sql,params){
    calls.push(sql.trim());
    const out=await db.query(sql,params);
    assert.ok(out.rows.every(row=>!Object.hasOwn(row,'code')));
    if (sql.trim().startsWith('INSERT INTO pg_temp.cleanpay_gift_archive')) {
      inner=(await db.query(`SELECT state,to_char(first_claim_at,'US') AS mic,
        redeemable,recipient_buyer_visible FROM pg_temp.cleanpay_gift_archive`)).rows[0];
    }
    return out;
  }},{asOf:now});
  assert.deepEqual(result,{result:'gift-metadata-archive-rehearsed-and-rolled-back',count:1,blockers:{}});
  assert.deepEqual(inner,{state:'CLAIM_UNCONFIRMED',mic:'123457',redeemable:false,recipient_buyer_visible:false});
  assert.equal(calls.at(-1),'ROLLBACK');
  assert.ok(calls.filter(s=>s.startsWith('INSERT')).every(s=>s.startsWith('INSERT INTO pg_temp.')));
  assert.doesNotMatch(calls.find(s=>s.includes('min(activated_at)')),/recipient|user_id/i);
  assert.equal((await db.query("SELECT to_regclass('pg_temp.cleanpay_gift_archive')::text AS name")).rows[0].name,null);
  assert.deepEqual((await db.query('SELECT id FROM public.promocodes')).rows,[{id:7}]);
  assert.deepEqual((await db.query('SELECT promocode_id FROM public.promocode_activations')).rows,[]);
});

test('wrong revision or existing temp table stops; late parity failure still rolls back',async t=>{
  const db=await fixture(t);
  await db.exec("UPDATE public.alembic_version SET version_num='1057'");
  assert.equal((await rehearseGiftArchive(db,{asOf:now})).blockers['expected-gift-target-1058'],1);
  await db.exec("UPDATE public.alembic_version SET version_num='1058'; CREATE TEMP TABLE cleanpay_gift_archive(id int);");
  await assert.rejects(rehearseGiftArchive(db,{asOf:now}),/already exists/);
  await db.exec('DROP TABLE pg_temp.cleanpay_gift_archive');
  let inserted=false;
  await assert.rejects(rehearseGiftArchive({async query(sql,params){
    if(inserted && sql.trim().startsWith('WITH expected AS MATERIALIZED')) throw new Error('test-late-parity-failure');
    const result=await db.query(sql,params);
    if(sql.trim().startsWith('INSERT INTO pg_temp.')) inserted=true;
    return result;
  }},{asOf:now}),/test-late-parity-failure/);
  assert.equal(inserted,true);
  assert.equal((await db.query("SELECT to_regclass('pg_temp.cleanpay_gift_archive')::text AS name")).rows[0].name,null);
});

test('null expiry is archived accurately while activation remains disabled',()=>{
  const snapshot={...one(),codes:[{...code,expires_at:null}]};
  const archived=planGiftArchive(snapshot,{asOf:now});
  assert.equal(archived.rows[0].state,'UNUSED_AT_SNAPSHOT');
  assert.equal(archived.rows[0].expires_at,null);
  assert.equal(archived.rows[0].redeemable,false);
  assert.equal(archived.rows[0].recipient_buyer_visible,false);
});