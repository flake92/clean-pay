import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { planReferralAliases } from "./plan-referral-aliases.mjs";

const importer = generateKeyPairSync("ed25519"), operator = generateKeyPairSync("ed25519");
const pem = ({publicKey}) => publicKey.export({format:"pem", type:"spki"}).toString();
const envelope = (value, key) => {
  const bytes = Buffer.from(JSON.stringify(value));
  return { bytes, signature: sign(null, bytes, key.privateKey) };
};
const scope = { target:"cleanpay-fixture-referral", generation:7, archiveSha256:"a".repeat(64), importSha256:"b".repeat(64) };
const imported = { format:"cleanpay.history-import.v1", ...scope, importedAccounts:[
  {legacyId:3,nativeId:103,state:"migrated"}, {legacyId:4,nativeId:104,state:"quarantined"},
] };
const approved = {legacyId:3, nativeId:103, archiveSha256:scope.archiveSha256, importSha256:scope.importSha256, decision:"approved"};
const op = {format:"cleanpay.history-operator.v1", ...scope, operatorDecisions:[approved]};
const evidence = {scope,importPublicKey:pem(importer),operatorPublicKey:pem(operator),
  importReceipt:envelope(imported,importer),operatorReceipt:envelope(op,operator)};
const old = "FictionalLongCode0123", other = "OtherSyntheticLong888";
const legacy = [{id:3,code:old,active:true},{id:4,code:other,active:false}];
const native = [{id:3,code:"Decoy3",active:true},{id:103,code:"Correct103",active:true},{id:104,code:null,active:false}];
const sample = {evidence,legacy,native};

test("uses verified owner pair and exact original case, redacts the report", () => {
  const p = planReferralAliases(sample);
  assert.deepEqual(p.report,{result:"offline-alias-plan-only",mapped:1,inactive:1});
  assert.equal(p.resolve(old),"Correct103");
  for (const missing of [old.toLowerCase(),old.slice(0,16),other,"Correct103"]) assert.equal(p.resolve(missing),null);
  assert.doesNotMatch(JSON.stringify(p), /FictionalLong|Correct103|Decoy3|OtherSynthetic/);
});

test("refuses ambiguous snapshots and missing, blocked or malformed target", () => {
  for (const x of [
    {...sample,legacy:[...legacy,{id:5,code:old,active:true}]},
    {...sample,native:[...native,{id:109,code:"Correct103",active:true}]},
    {...sample,native:native.filter(row=>row.id!==103)},
    {...sample,native:native.map(row=>row.id===103?{...row,active:false}:row)},
    {...sample,native:native.map(row=>row.id===103?{...row,code:old}:row)},
    {...sample,legacy:[{id:3,code:"Wrong-Code-With-Hyphen",active:true}]},
  ]) assert.equal(planReferralAliases(x).resolve,null);
});

test("revoked or tampered approval never falls back to matching numeric owner", () => {
  const revoked = envelope({...op,operatorDecisions:[{...approved,decision:"revoked"}]},operator);
  const tampered = Buffer.from(evidence.operatorReceipt.bytes);
  tampered[tampered.length-2] ^= 1;
  for (const e of [
    {...evidence,operatorReceipt:revoked},
    {...evidence,operatorReceipt:{...evidence.operatorReceipt,bytes:tampered}},
    {...evidence,scope:{...scope,generation:8}},
  ]) assert.equal(planReferralAliases({...sample,evidence:e}).resolve,null);
});

test("caps the number of observations and does not resolve a quarantined source", () => {
  assert.equal(planReferralAliases({...sample,legacy:new Array(25001).fill(legacy[0])}).resolve,null);
  assert.equal(planReferralAliases({...sample,legacy:[{...legacy[1],active:true}]}).resolve,null);
});
