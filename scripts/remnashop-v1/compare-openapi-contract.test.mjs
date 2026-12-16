import test from "node:test";
import assert from "node:assert/strict";
import {compareOpenApi} from "./compare-openapi-contract.mjs";
const make=()=>({openapi:"3.1.0",paths:{"/old":{get:{responses:{"200":{$ref:"#/components/responses/OK"}}}}, "/keep":{post:{requestBody:{content:{"application/json":{schema:{$ref:"#/components/schemas/A"}}}},responses:{}}}},components:{responses:{OK:{description:"ok"}},schemas:{A:{type:"object",properties:{recursive:{$ref:"#/components/schemas/A"},description:{type:"string"}}}},securitySchemes:{cookie:{type:"apiKey",in:"cookie",name:"cid"}}}});
test("finds removals and additive surface",()=>{
 const a=make(), b=make(); delete b.paths["/old"]; b.paths["/new"]={get:{responses:{}}};
 const d=compareOpenApi(a,b);assert.deepEqual(d.removed,["GET /old"]);assert.deepEqual(d.added,["GET /new"]);assert.deepEqual(d.changed,[]);
});
test("finds transitive recursive shape changes, including properties named description",()=>{
 const a=make(), b=make();b.components.schemas.A.properties.description.type="number";
 assert.deepEqual(compareOpenApi(a,b).changed,[{operation:"POST /keep",sections:["requestBody"]}]);
});
test("ignores prose but detects auth drift and fails closed on unresolved references",()=>{
 const a=make(), b=make();b.components.responses.OK.description="renamed";b.paths["/keep"].post.security=[{cookie:[]}];
 assert.deepEqual(compareOpenApi(a,b).changed,[{operation:"POST /keep",sections:["security"]}]);
 delete b.components.schemas.A;assert.throws(()=>compareOpenApi(a,b),/unresolved schema reference/);
});
test("an unsupported path-item reference is reported, not silently omitted",()=>{
 const a=make(), b=make(); b.paths["/keep"]={$ref:"#/components/pathItems/Keep"};
 assert.throws(()=>compareOpenApi(a,b),/unsupported OpenAPI path item/);
});
