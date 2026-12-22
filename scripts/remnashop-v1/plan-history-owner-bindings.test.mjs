import test from "node:test";
import assert from "node:assert/strict";
import { planHistoryOwnerBindings as plan } from "./plan-history-owner-bindings.mjs";

const archiveSha256 = "a".repeat(64), importSha256 = "b".repeat(64);
const importedAccounts = [
  { legacyId: 3, nativeId: 103, state:"migrated" },
  { legacyId: 4, nativeId: 4, state:"migrated" },
  { legacyId: 7, nativeId: 207, state:"quarantined" },
];
const approved = {legacyId:3,nativeId:103,archiveSha256,importSha256,decision:"approved"};
const input = {archiveSha256,importSha256,importedAccounts,operatorDecisions:[approved]};

test("plans only the exact independently attested mapping, not matching IDs",()=>{
  assert.deepEqual(plan(input),{
    report:{result:"planning-only",approved:1,revoked:0,unreviewed:2},
    bindings:[{legacyId:3,nativeId:103,archiveSha256,importSha256}],
  });
  assert.deepEqual(plan({...input,operatorDecisions:[]}).bindings,[]);
});

test("revoked and unreviewed identities get no binding and reports omit identity fields",()=>{
  const output=plan({...input,operatorDecisions:[{...approved,decision:"revoked"}]});
  assert.deepEqual(output.bindings,[]);
  assert.deepEqual(output.report,{result:"planning-only",approved:0,revoked:1,unreviewed:2});
  assert.doesNotMatch(JSON.stringify(output.report),/legacyId|nativeId|archiveSha256|importSha256/);
});

test("mismatched hash, wrong target, and unknown import pair each fail closed",()=>{
  for (const [extra,reason] of [[{importSha256:"c".repeat(64)},"receipt-scope-mismatch"],
    [{archiveSha256:"c".repeat(64)},"receipt-scope-mismatch"],[{nativeId:4},"owner-pair-not-imported"],
    [{legacyId:2},"owner-pair-not-imported"]]){
    assert.deepEqual(plan({...input,operatorDecisions:[{...approved,...extra}]}),
      {report:{result:"blocked",reason},bindings:null});
  }
});

test("duplicate or contradictory decisions and duplicate imported identities block the entire batch",()=>{
  assert.equal(plan({...input,operatorDecisions:[approved,{...approved,decision:"revoked"}]}).report.reason,"ambiguous-operator-decision");
  assert.equal(plan({...input,importedAccounts:[...importedAccounts,{legacyId:11,nativeId:103,state:"migrated"}]}).report.reason,"duplicate-import-identity");
  assert.equal(plan({...input,importedAccounts:[...importedAccounts,{legacyId:3,nativeId:31,state:"migrated"}]}).report.reason,"duplicate-import-identity");
});

test("quarantined users, contact fields and malformed shapes never produce a serving binding",()=>{
  assert.equal(plan({...input,operatorDecisions:[{...approved,legacyId:7,nativeId:207}]}).report.reason,"quarantined-owner-must-stay-unbound");
  assert.equal(plan({...input,operatorDecisions:[{...approved,email:"fixture.invalid"}]}).report.reason,"invalid-operator-decision");
  assert.equal(plan({...input,importedAccounts:[null]}).report.reason,"invalid-import-receipt");
  assert.equal(plan({...input,archiveSha256:"not-a-hash"}).report.reason,"untrusted-or-unbounded-evidence");
  assert.equal(plan(null).report.reason,"untrusted-or-unbounded-evidence");
});
