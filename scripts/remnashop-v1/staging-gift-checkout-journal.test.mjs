import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const sql=await readFile(new URL('./staging-gift-checkout-journal.sql',import.meta.url),'utf8');
const schema='cleanpay_gift_checkout_staging';
const origin='https://native.fixture.invalid';
const other='https://other.fixture.invalid';
const provider='fixture-main';
const operation='00000000-0000-4000-8000-000000000001';
const second='00000000-0000-4000-8000-000000000002';
const h='a'.repeat(64);
async function setup(t) {
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(sql);
  return db;
}
const one=async(db,s,args)=>(await db.query(s,args)).rows[0];
const reserve=(db,opt={})=>one(db,'SELECT * FROM '+schema+'.reserve_invoice($1,$2,$3,$4,$5,$6,$7)',
 [opt.origin??origin,opt.owner??3,opt.operation??operation,opt.hash??h,opt.minor??1500,opt.currency??'USD',opt.provider??provider]);
const bind=(db,opt={})=>one(db,'SELECT '+schema+'.bind_invoice($1,$2,$3,$4,$5) AS ok',
 [opt.origin??origin,opt.owner??3,opt.operation??operation,opt.provider??provider,opt.external??'fixture-invoice-1']);
const hold=(db,opt={})=>one(db,'SELECT '+schema+'.hold_invoice($1,$2,$3,$4) AS ok',
 [opt.origin??origin,opt.owner??3,opt.operation??operation,opt.provider??provider]);

test('one committed intent, owner scoped pending replay, and quote or account drift conflict',async t=>{
  const db=await setup(t);
  assert.deepEqual(await reserve(db),{decision:'SEND_ONCE',external:null});
  assert.equal((await reserve(db)).decision,'DO_NOT_RESEND');
  assert.equal((await bind(db,{owner:4})).ok,false);
  assert.equal((await bind(db)).ok,true);
  assert.equal((await bind(db,{external:'different'})).ok,false);
  assert.deepEqual(await reserve(db),{decision:'REPLAY',external:'fixture-invoice-1'});
  for(const scope of [{minor:1499},{currency:'RUB'},{hash:'b'.repeat(64)},{provider:'fixture-other'}]) {
    assert.deepEqual(await reserve(db,scope),{decision:'CONFLICT',external:null});
  }
});

test('same buyer numbers do not collide across origins and external references do not leak across owners',async t=>{
  const db=await setup(t);
  for(const origin of [undefined,other]){
    assert.equal((await reserve(db,{origin})).decision,'SEND_ONCE');
    assert.equal((await bind(db,{origin})).ok,true);
  }
  assert.equal((await reserve(db,{owner:4})).decision,'SEND_ONCE');
  assert.equal((await bind(db,{owner:4})).ok,false);
  assert.deepEqual(await reserve(db,{owner:4}),{decision:'DO_NOT_RESEND',external:null});
  assert.equal((await reserve(db,{operation:second,provider:'fixture-other'})).decision,'SEND_ONCE');
  assert.equal((await bind(db,{operation:second,provider:'fixture-other'})).ok,true);
});

test('uncertainty cannot redispatch, be rebound, or expose a provider reference',async t=>{
  const db=await setup(t);
  assert.equal((await reserve(db)).decision,'SEND_ONCE');
  assert.equal((await hold(db,{provider:'fixture-other'})).ok,false);
  assert.equal((await hold(db)).ok,true);
  assert.equal((await hold(db)).ok,false);
  assert.equal((await bind(db)).ok,false);
  assert.deepEqual(await reserve(db),{decision:'DO_NOT_RESEND',external:null});
});

test('provisioned worker can reserve but cannot read or change the journal directly',async t=>{
  const db=await setup(t);
  await db.exec('CREATE ROLE fixture_worker; CREATE ROLE fixture_outsider; GRANT USAGE ON SCHEMA '+schema+
    ' TO fixture_worker,fixture_outsider; GRANT EXECUTE ON FUNCTION '+schema+
    '.reserve_invoice(text,integer,uuid,text,bigint,text,text) TO fixture_worker');
  await db.exec('SET ROLE fixture_outsider');
  await assert.rejects(reserve(db),{code:'42501'});
  await db.exec('RESET ROLE; SET ROLE fixture_worker');
  assert.equal((await reserve(db)).decision,'SEND_ONCE');
  await assert.rejects(db.query('SELECT * FROM '+schema+'.invoice_intents'),{code:'42501'});
  await assert.rejects(db.query("UPDATE "+schema+".invoice_intents SET state='UNKNOWN'"),{code:'42501'});
  await assert.rejects(bind(db),{code:'42501'});
});
