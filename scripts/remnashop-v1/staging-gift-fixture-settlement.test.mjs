import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const schema='cleanpay_gift_checkout_staging';
const sql1=await readFile(new URL('./staging-gift-checkout-journal.sql',import.meta.url),'utf8');
const sql2=await readFile(new URL('./staging-gift-fixture-settlement.sql',import.meta.url),'utf8');
const uid=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const origin='https://native.fixture.invalid';
const quote='a'.repeat(64), receipt='b'.repeat(64);
const box={version:'fixture-key-1',handle:'c'.repeat(64),nonce:'A'.repeat(16),tag:'A'.repeat(22),sealed:'AA'};
const one=async(db,s,args)=>(await db.query(s,args)).rows[0];
async function setup(t){const db=new PGlite(); t.after(()=>db.close());await db.exec(sql1);await db.exec(sql2);return db;}
async function invoice(db,x={}){
 const op=x.op??uid(1), ext=x.external??'fixture-first', provider=x.provider??'fixture-only-provider';
 await db.query('SELECT * FROM '+schema+'.reserve_invoice($1,3,$2,$3,1500,$4,$5)',[origin,op,quote,'USD',provider]);
 if(x.bind!==false)await db.query('SELECT '+schema+'.bind_invoice($1,3,$2,$3,$4)',[origin,op,provider,ext]);
 return (await one(db,'SELECT clock_timestamp()::text AS at',[])).at;
}
const install=(db,at,x={})=>one(db,'SELECT '+schema+'.install_fixture_settlement($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) AS outcome',
 [x.origin??origin,x.owner??3,x.operation??uid(1),x.quote??quote,x.minor??1500,x.currency??'USD',x.external??'fixture-first',
  x.event??uid(2),x.receipt??receipt,x.at??at,JSON.stringify(x.box??box)]).then(r=>r.outcome);
test('verified fixture event inserts one sealed envelope, replay cannot replace the original',async t=>{
 const db=await setup(t);const at=await invoice(db);
 assert.equal(await install(db,at),'ISSUED');
 assert.equal(await install(db,at,{box:{...box,sealed:'BB'}}),'ALREADY_ISSUED');
 const saved=await one(db,"SELECT sealed_code,expires_at=paid_at+interval '365 days' AS expiry FROM "+schema+'.fixture_issuance',[]);
 assert.deepEqual(saved,{sealed_code:box,expiry:true});
 assert.equal(await install(db,at,{receipt:'d'.repeat(64)}),'HELD');
});
test('pending status, fixture provider, exact quote and independently verified event shape are required',async t=>{
 const db=await setup(t);const at=await invoice(db,{bind:false});
 assert.equal(await install(db,at),'HELD');
 await db.query('SELECT '+schema+'.bind_invoice($1,3,$2,$3,$4)',[origin,uid(1),'fixture-only-provider','fixture-first']);
 for(const x of [{owner:4},{quote:receipt},{minor:1499},{currency:'RUB'},{external:'wrong'},
   {at:'2000-01-01T00:00:00Z'},{at:'infinity'},{at:'2099-01-01T00:00:00Z'},{box:{code:'PLAINTEXT-NOT-ALLOWED'}}]){
  assert.equal(await install(db,at,x),'HELD');
 }
 assert.equal((await one(db,'SELECT count(*)::int AS n FROM '+schema+'.fixture_issuance',[])).n,0);
});
test('an event cannot credit another invoice, even with the same amount',async t=>{
 const db=await setup(t);const first=await invoice(db);
 const second=await invoice(db,{op:uid(3),external:'fixture-second'});
 assert.equal(await install(db,first),'ISSUED');
 assert.equal(await install(db,second,{operation:uid(3),external:'fixture-second'}),'HELD');
 const nonFixture=await invoice(db,{op:uid(4),external:'fixture-third',provider:'non-fixture'});
 assert.equal(await install(db,nonFixture,{operation:uid(4),external:'fixture-third',event:uid(5)}),'HELD');
});
test('checkout worker cannot settle, settlement worker cannot read either table',async t=>{
 const db=await setup(t);const at=await invoice(db);
 await db.exec('CREATE ROLE fixture_checkout; CREATE ROLE fixture_settlement; GRANT USAGE ON SCHEMA '+schema+
 ' TO fixture_checkout,fixture_settlement; GRANT EXECUTE ON FUNCTION '+schema+
 '.install_fixture_settlement(text,integer,uuid,text,bigint,text,text,uuid,text,timestamptz,jsonb) TO fixture_settlement; SET ROLE fixture_checkout');
 await assert.rejects(install(db,at),{code:'42501'});
 await db.exec('RESET ROLE; SET ROLE fixture_settlement');
 assert.equal(await install(db,at),'ISSUED');
 await assert.rejects(db.query('SELECT * FROM '+schema+'.fixture_issuance'),{code:'42501'});
 await assert.rejects(db.query('SELECT * FROM '+schema+'.invoice_intents'),{code:'42501'});
});
