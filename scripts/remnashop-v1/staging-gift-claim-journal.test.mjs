import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const schema='cleanpay_gift_claim_staging';
const sql=await readFile(new URL('./staging-gift-claim-journal.sql',import.meta.url),'utf8');
const env='https://native.fixture.invalid';
const other='https://other.fixture.invalid';
const uid=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const digest='a'.repeat(64), rev='b'.repeat(64), quote='c'.repeat(64), proof='d'.repeat(64);
async function setup(t){const db=new PGlite(); t.after(()=>db.close());await db.exec(sql);return db;}
const one=async(db,s,args)=>(await db.query(s,args)).rows[0];
const seed=(db,x={})=>db.query('INSERT INTO '+schema+'.grants VALUES($1,$2,$3,$4,$5,$6,$7)',
 [x.origin??env,x.id??uid(1),x.payment??uid(2),x.digest??digest,x.expiry??'2099-01-01T00:00:00Z',x.funding??'SETTLED_VERIFIED',x.days??0]);
const claim=(db,x={})=>one(db,'SELECT * FROM '+schema+'.claim($1,$2,$3,$4,$5,$6,$7,$8)',
 [x.origin??env,x.digest??digest,x.actor??3,x.operation??uid(3),x.nonce??uid(4),x.panel??uid(5),x.revision??rev,x.quote??quote]);
const finish=(db,operation,x={})=>one(db,'SELECT '+schema+'.'+operation+'($1,$2,$3,$4,$5,$6,$7,$8'+(operation==='confirm'?',$9':'')+') AS ok',
 [x.origin??env,x.id??uid(1),x.actor??3,x.operation??uid(3),x.nonce??uid(4),x.panel??uid(5),x.revision??rev,x.quote??quote,...(operation==='confirm'?[x.receipt??proof]:[])]);
test('only one scoped recipient obtains a grant and other owners do not receive identifiers',async t=>{
 const db=await setup(t);await seed(db);
 const both=await Promise.all([claim(db),claim(db,{actor:4,operation:uid(6),nonce:uid(7)})]);
 assert.deepEqual(both.map(x=>x.decision).sort(),['DISPATCH_ONCE','NOT_AVAILABLE']);
 assert.equal(both.find(x=>x.decision==='NOT_AVAILABLE').grant_ref,null);
});
test('unknown never re-dispatches; confirmation binds recipient, panel, original quote and revision',async t=>{
 const db=await setup(t);await seed(db);assert.equal((await claim(db)).decision,'DISPATCH_ONCE');
 assert.equal((await finish(db,'hold')).ok,true);
 assert.deepEqual(await claim(db),{decision:'DO_NOT_RESEND',grant_ref:null});
 for(const x of [{origin:other},{actor:4},{operation:uid(6)},{nonce:uid(7)},{panel:uid(8)},{revision:proof},{quote:proof},{receipt:'bad'}]){
  assert.equal((await finish(db,'confirm',x)).ok,false);
 }
 assert.equal((await finish(db,'confirm')).ok,true);
 assert.deepEqual(await claim(db),{decision:'RECORDED',grant_ref:null});
 assert.deepEqual(await claim(db,{quote:proof}),{decision:'NOT_AVAILABLE',grant_ref:null});
 assert.deepEqual(await claim(db,{revision:proof}),{decision:'NOT_AVAILABLE',grant_ref:null});
});
test('scope is origin-bound and database time or held funding block first dispatch',async t=>{
 const db=await setup(t);await seed(db,{expiry:'2000-01-01T00:00:00Z'});
 await seed(db,{origin:other,funding:'HELD'});
 await seed(db,{id:uid(9),payment:uid(10),digest:rev});
 assert.deepEqual(await claim(db),{decision:'NOT_AVAILABLE',grant_ref:null});
 assert.equal((await claim(db,{origin:other})).decision,'NOT_AVAILABLE');
 assert.equal((await claim(db,{digest:rev})).decision,'DISPATCH_ONCE');
});
test('dispatcher cannot read raw grants or confirm effects',async t=>{
 const db=await setup(t);await seed(db);
 await db.exec('CREATE ROLE fixture_dispatch; GRANT USAGE ON SCHEMA '+schema+
 ' TO fixture_dispatch; GRANT EXECUTE ON FUNCTION '+schema+'.claim(text,text,integer,uuid,uuid,uuid,text,text) TO fixture_dispatch; SET ROLE fixture_dispatch');
 assert.equal((await claim(db)).decision,'DISPATCH_ONCE');
 await assert.rejects(db.query('SELECT code_hmac FROM '+schema+'.grants'),{code:'42501'});
 await assert.rejects(finish(db,'confirm'),{code:'42501'});
});
