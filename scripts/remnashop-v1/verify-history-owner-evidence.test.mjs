import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign} from "node:crypto";
import {verifyHistoryOwnerEvidence as check} from "./verify-history-owner-evidence.mjs";

const importer=generateKeyPairSync("ed25519"),operator=generateKeyPairSync("ed25519");
const pem = ({publicKey}) => publicKey.export({format:"pem",type:"spki"}).toString();
const envelope=(value,key)=> {
 const bytes=Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value));
 return {bytes,signature:sign(null,bytes,key.privateKey)};
};
const scope={target:"cleanpay-fixture-0130",generation:17,archiveSha256:"a".repeat(64),importSha256:"b".repeat(64)};
const imp={format:"cleanpay.history-import.v1",...scope,importedAccounts:[
 {legacyId:3,nativeId:103,state:"migrated"},{legacyId:4,nativeId:104,state:"migrated"},
]};
const decision={legacyId:3,nativeId:103,archiveSha256:scope.archiveSha256,importSha256:scope.importSha256,decision:"approved"};
const op={format:"cleanpay.history-operator.v1",...scope,operatorDecisions:[decision]};
const good={scope,importPublicKey:pem(importer),operatorPublicKey:pem(operator),
 importReceipt:envelope(imp,importer),operatorReceipt:envelope(op,operator)};

test("only independently signed and scope-pinned documents produce an offline plan",()=>{
 const r=check(good);
 assert.deepEqual(r.report,{result:"planning-only",approved:1,revoked:0,unreviewed:1});
 assert.deepEqual(r.bindings,[{legacyId:3,nativeId:103,archiveSha256:scope.archiveSha256,importSha256:scope.importSha256}]);
});

test("modified bytes, swapped receipts and same-role or wrong public keys fail closed",()=>{
 const bad=Buffer.from(good.operatorReceipt.bytes);bad[20]^=1;
 for(const x of [{...good,operatorReceipt:{...good.operatorReceipt,bytes:bad}},
   {...good,importReceipt:good.operatorReceipt,operatorReceipt:good.importReceipt},
   {...good,operatorPublicKey:pem(importer),operatorReceipt:envelope(op,importer)},
   {...good,operatorPublicKey:pem(generateKeyPairSync("ed25519"))}]){
  assert.equal(check(x).bindings,null);
 }
});

test("a signed but stale generation, different target or different archive is not accepted",()=>{
 for(const patch of [{generation:16},{target:"other-cabinet"},{archiveSha256:"c".repeat(64)}]){
  assert.equal(check({...good,operatorReceipt:envelope({...op,...patch},operator)}).report.reason,"signed-receipt-scope-mismatch");
 }
 assert.equal(check({...good,scope:{...scope,generation:18}}).report.reason,"signed-receipt-scope-mismatch");
});

test("signed revocation applies the deny and a wrong imported pair never produces a binding",()=>{
 const denied=check({...good,operatorReceipt:envelope({...op,operatorDecisions:[{...decision,decision:"revoked"}]},operator)});
 assert.equal(denied.report.revoked,1);assert.deepEqual(denied.bindings,[]);
 const conflict=check({...good,operatorReceipt:envelope({...op,operatorDecisions:[{...decision,nativeId:104}]},operator)});
 assert.equal(conflict.report.reason,"owner-pair-not-imported");
});

test("capped and malformed signed data or payload-picked scope is refused",()=>{
 const oversized={bytes:Buffer.alloc(8*1024*1024+1),signature:Buffer.alloc(64)};
 for(const receipt of [oversized,envelope(Buffer.from([0xff,0xff]),operator),envelope({...op,extra:"unexpected"},operator)]){
  assert.equal(check({...good,operatorReceipt:receipt}).bindings,null);
 }
 const duplicate = Buffer.from(JSON.stringify(op).replace('"generation":17','"generation":0,"generation":17'));
 assert.equal(check({...good,operatorReceipt:envelope(duplicate,operator)}).bindings,null);
 assert.equal(check({...good,scope:null}).bindings,null);
 assert.equal(check(null).bindings,null);
});
