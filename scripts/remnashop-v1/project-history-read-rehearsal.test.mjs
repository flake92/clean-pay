import assert from "node:assert/strict";
import { test } from "node:test";
import { projectHistoryReadRehearsal as project } from "./project-history-read-rehearsal.mjs";
const row={id:1,ownerId:3,status:"PAID",kind:"RENEW",currency:"USD",total:"4.50",createdAt:"2026-12-12T15:00:00.1Z",providerSecret:"hidden"};
const old={...row,ownerId:8,status:"COMPLETED",kind:"GIFT",paymentRef:"hidden",total:"5"};
const fixture={accountId:3,verifiedLegacyOwners:[{nativeId:3,legacyId:8}],legacyRows:[old],nativeRows:[row]};
test("keeps historical gift and native renewal separate even with the same numeric id",()=>{
  const result=project(fixture);
  assert.equal(result.status,"read-only");
  assert.deepEqual(result.items.map(x => [x.key,x.status,x.purchaseType,x.amount]),[["legacy:1","COMPLETED","GIFT","5.00"],["native:1","PAID","RENEW","4.50"]]);
  assert.equal(result.items.some(x=>["ownerId","providerSecret","paymentRef"].some(k=>k in x)),false);
});
test("fails closed on a foreign native row, unverified legacy owner or conflicting identity",()=>{
  for(const overrides of [
    {nativeRows:[{...row,ownerId:4}]},
    {legacyRows:[{...old,ownerId:4}]},
    {verifiedLegacyOwners:[{nativeId:4,legacyId:8}]},
    {verifiedLegacyOwners:[{nativeId:3,legacyId:8},{nativeId:3,legacyId:8}]},
  ]) assert.deepEqual(project({...fixture,...overrides}),{status:"unavailable",items:[]});
});
test("does not conceal duplicates, fractional cents or a malformed date",()=>{
  for(const nativeRows of [[row,row],[{...row,total:"4.505"}],[{...row,createdAt:"2026-02-31T15:00:00Z"}]]) {
    assert.equal(project({...fixture,nativeRows}).status,"unavailable");
  }
});
test("limits the combined result deterministically without making rows actionable",()=>{
  const result=project({...fixture,limit:1,nativeRows:[{...row,createdAt:"2026-12-12T15:00:00.100001Z"}]});
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].key,"native:1");
  assert.equal("action" in result.items[0],false);
});
