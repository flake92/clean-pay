import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const origin='https://native.fixture.invalid';
const uid=n=>'00000000-0000-4000-8000-00000000000'+n;
const op=uid(1), event=uid(2), claimOp=uid(3), nonce=uid(4), panel=uid(5);
const hash='a'.repeat(64), external='fixture-'+op, rev='d'.repeat(64), quote='e'.repeat(64);
const end='2098-01-01T12:00:00Z';
const box={version:'fixture-checkout-v1',handle:'c'.repeat(64),nonce:'B'.repeat(16),tag:'A'.repeat(22),sealed:'AA'};
const sql=await Promise.all(['staging-gift-checkout-journal.sql','staging-gift-fixture-settlement.sql','staging-gift-claim-journal.sql','staging-gift-fixture-grant-bridge.sql','staging-gift-fixture-panel-effect.sql','staging-gift-fixture-redeem.sql'].map(f=>readFile(new URL('./'+f,import.meta.url),'utf8')));
const claim=(db)=>db.query('SELECT decision FROM cleanpay_gift_claim_staging.claim($1,$2,4,$3,$4,$5,$6,$7)',[origin,box.handle,claimOp,nonce,panel,rev,quote]).then(x=>x.rows[0].decision);
const apply=(db,v={})=>db.query('SELECT cleanpay_gift_claim_staging.apply_fixture_claim($1,$2,$3,$4,$5,$6,$7,$8) AS result',
 [v.origin??origin,op,v.recipient??4,claimOp,nonce,v.panel??panel,v.revision??rev,quote]).then(x=>x.rows[0].result);
async function setup(t){
 const db=new PGlite(); t.after(()=>db.close());
 for(const statement of sql)await db.exec(statement);
 await db.query("SELECT * FROM cleanpay_gift_checkout_staging.reserve_invoice($1,3,$2,$3,1500,'USD','fixture-only-provider')",[origin,op,hash]);
 await db.query("SELECT cleanpay_gift_checkout_staging.bind_invoice($1,3,$2,'fixture-only-provider',$3)",[origin,op,external]);
 assert.equal((await db.query("SELECT cleanpay_gift_checkout_staging.install_fixture_settlement($1,3,$2,$3,1500,'USD',$4,$5,$6,clock_timestamp(),$7::jsonb) AS result",
  [origin,op,hash,external,event,'b'.repeat(64),JSON.stringify(box)])).rows[0].result,'ISSUED');
 assert.equal((await db.query("SELECT cleanpay_gift_claim_staging.link_fixture_issuance($1,3,$2) AS result",[origin,op])).rows[0].result,'LINKED');
 await db.query('INSERT INTO cleanpay_gift_claim_staging.fixture_panel_state VALUES($1,4,$2,$3,$4),($1,3,$5,$3,$4)',[origin,panel,rev,end,uid(6)]);
 return db;
}
test('first commit extends only exact fixture recipient +30 days and replay never extends again',async t=>{
 const db=await setup(t);
 assert.equal(await apply(db),'HELD');
 assert.equal(await claim(db),'DISPATCH_ONCE');
 for(const v of [{recipient:3},{origin:'https://other.invalid'},{panel:uid(6)},{revision:hash}])assert.equal(await apply(db,v),'HELD');
 assert.equal(await apply(db),'APPLIED'); assert.equal(await apply(db),'ALREADY_APPLIED');
 const r=await db.query("SELECT recipient_id,panel_id,extract(epoch FROM expires_at-$1::timestamptz)::int AS seconds FROM cleanpay_gift_claim_staging.fixture_panel_state ORDER BY recipient_id",[end]);
 assert.deepEqual(r.rows,[{recipient_id:3,panel_id:uid(6),seconds:0},{recipient_id:4,panel_id:panel,seconds:2592000}]);
 assert.equal((await db.query("SELECT state FROM cleanpay_gift_claim_staging.claims")).rows[0].state,'FULFILLED');
});
test('stale fixture revision or uncertain claim cannot mutate any subscription',async t=>{
 const db=await setup(t);assert.equal(await claim(db),'DISPATCH_ONCE');
 await db.query("UPDATE cleanpay_gift_claim_staging.fixture_panel_state SET revision=$1 WHERE recipient_id=4",[hash]);
 assert.equal(await apply(db),'HELD');
 await db.query("UPDATE cleanpay_gift_claim_staging.fixture_panel_state SET revision=$1 WHERE recipient_id=4",[rev]);
 await db.query('SELECT cleanpay_gift_claim_staging.hold($1,$2,4,$3,$4,$5,$6,$7)',[origin,op,claimOp,nonce,panel,rev,quote]);
 assert.equal(await apply(db),'HELD');
 assert.equal((await db.query("SELECT count(*)::int AS n FROM cleanpay_gift_claim_staging.fixture_panel_state WHERE expires_at=$1",[end])).rows[0].n,2);
});
test('dispatch role cannot apply effect, separate fixture effect role cannot change state directly',async t=>{
 const db=await setup(t);assert.equal(await claim(db),'DISPATCH_ONCE');
 await db.exec('CREATE ROLE fixture_dispatch; CREATE ROLE fixture_effect; GRANT USAGE ON SCHEMA cleanpay_gift_claim_staging TO fixture_dispatch,fixture_effect; GRANT EXECUTE ON FUNCTION cleanpay_gift_claim_staging.apply_fixture_claim(text,uuid,integer,uuid,uuid,uuid,text,text) TO fixture_effect; SET ROLE fixture_dispatch');
 await assert.rejects(apply(db),{code:'42501'});
 await db.exec('RESET ROLE; SET ROLE fixture_effect');
 assert.equal(await apply(db),'APPLIED');
 await assert.rejects(db.query('UPDATE cleanpay_gift_claim_staging.fixture_panel_state SET expires_at=now()'),{code:'42501'});
});

const redeem = (db,recipient=4,operation=claimOp,digest=box.handle,nativeOrigin=origin) =>
  db.query('SELECT cleanpay_gift_claim_staging.redeem_fixture_gift($1,$2,$3,$4,$5) AS result',
    [nativeOrigin,digest,recipient,operation,nonce]).then(x=>x.rows[0].result);
test('atomic browser fixture makes one scoped grant effective and replay proves original receipt',async t=>{
  const db=await setup(t);
  assert.equal(await redeem(db,4,claimOp,hash),'NOT_AVAILABLE');
  assert.equal(await redeem(db,4,claimOp,box.handle,'https://other.invalid'),'NOT_AVAILABLE');
  assert.equal(await redeem(db,7),'NOT_AVAILABLE');
  assert.equal(await redeem(db),'RECORDED');
  assert.equal(await redeem(db),'RECORDED');
  assert.equal(await redeem(db,3),'NOT_AVAILABLE');
  assert.equal(await redeem(db,4,uid(7)),'NOT_AVAILABLE');
  assert.deepEqual((await db.query("SELECT recipient_id,extract(epoch FROM expires_at-$1::timestamptz)::int AS seconds FROM cleanpay_gift_claim_staging.fixture_panel_state ORDER BY recipient_id",[end])).rows,
    [{recipient_id:3,seconds:0},{recipient_id:4,seconds:2592000}]);
});
test('failed internal effect rolls reservation back; web role has only the atomic function',async t=>{
  const db=await setup(t);
  await db.exec("ALTER TABLE cleanpay_gift_claim_staging.fixture_panel_state ADD CHECK(expires_at<'2098-01-02T00:00Z')");
  await assert.rejects(redeem(db),{code:'23514'});
  assert.equal((await db.query('SELECT count(*)::int AS n FROM cleanpay_gift_claim_staging.claims')).rows[0].n,0);
  await db.exec("CREATE ROLE fx_web; GRANT USAGE ON SCHEMA cleanpay_gift_claim_staging TO fx_web; GRANT EXECUTE ON FUNCTION cleanpay_gift_claim_staging.redeem_fixture_gift(text,text,integer,uuid,uuid) TO fx_web; SET ROLE fx_web");
  await assert.rejects(apply(db),{code:'42501'});
  await assert.rejects(db.query('SELECT * FROM cleanpay_gift_claim_staging.claims'),{code:'42501'});
});
