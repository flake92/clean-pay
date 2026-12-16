import fs from "node:fs";
import {pathToFileURL} from "node:url";
import {isDeepStrictEqual} from "node:util";

const verbs = new Set(["get","put","post","delete","options","head","patch","trace"]);
const docKeys = new Set(["description","summary","example","examples","title","externalDocs","operationId","tags"]);
const operationFields = ["requestBody","responses","callbacks","servers"];
const sorted = items => [...items].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
const own = (o,k) => Object.hasOwn(o,k);
function follow(document, pointer) {
  if (typeof pointer !== "string" || !pointer.startsWith("#/")) throw Error("nonlocal schema reference");
  return pointer.slice(2).split("/").reduce((o, token) => {
    const k=decodeURIComponent(token).replaceAll("~1","/").replaceAll("~0","~");
    if (o == null || typeof o !== "object" || !own(o,k)) throw Error("unresolved schema reference");
    return o[k];
  },document);
}
function projection(document, value) {
  const links=new Map();
  function normalize(o, container) {
    if (Array.isArray(o)) return o.map(x=>normalize(x));
    if (o == null || typeof o !== "object") return o;
    if (own(o,"$ref") && !links.has(o.$ref)) {
      links.set(o.$ref,null);
      links.set(o.$ref,normalize(follow(document,o.$ref)));
    }
    const names = new Set(["properties","patternProperties","dependentSchemas","mapping","headers","content","responses","securitySchemes"]);
    return Object.fromEntries(sorted(Object.entries(o)
      .filter(([k])=>names.has(container)||!docKeys.has(k))
      .map(([k,v])=>[k,normalize(v,k)])));
  }
  const normalized=normalize(value);
  return [normalized,Object.fromEntries(sorted(links))];
}
function operations(document) {
  if (!document || !document.openapi || typeof document.paths!=="object" || !Object.keys(document.paths).length)
    throw Error("empty or invalid OpenAPI document");
  const map=new Map();
  for (const [path,entry] of sorted(Object.entries(document.paths))) {
    if (!path.startsWith("/") || entry == null || typeof entry !== "object" || Array.isArray(entry) || own(entry,"$ref"))
      throw Error("unsupported OpenAPI path item; resolve it before comparison");
    for (const [verb,op] of sorted(Object.entries(entry))) {
      if (!verbs.has(verb)) continue;
      const security=op.security ?? document.security ?? [];
      if (!Array.isArray(security)) throw Error("invalid security requirements");
      const schemes=[...new Set(security.flatMap(x=>Object.keys(x)))].sort();
      const resolved=Object.fromEntries(schemes.map(name=>{
        const item=document.components?.securitySchemes?.[name];
        if (!item) throw Error("unresolved security scheme");
        return [name,item];
      }));
      const parts={security:projection(document,{requirements:security,securitySchemes:resolved}),
        parameters:projection(document,[...(entry.parameters??[]),...(op.parameters??[])])};
      for (const k of operationFields) parts[k]=projection(document,op[k]??(k==="servers"?(entry.servers??document.servers??null):null));
      map.set(verb.toUpperCase()+" "+path,parts);
    }
  }
  if (!map.size) throw Error("no OpenAPI operations found");
  return map;
}
export function compareOpenApi(base,candidate) {
  const a=operations(base), b=operations(candidate);
  const added=[...b.keys()].filter(k=>!a.has(k)).sort();
  const removed=[...a.keys()].filter(k=>!b.has(k)).sort();
  const changed=[];
  for(const name of [...a.keys()].filter(k=>b.has(k)).sort()) {
    const sections=Object.keys(a.get(name)).filter(k=>!isDeepStrictEqual(a.get(name)[k],b.get(name)[k]));
    if(sections.length) changed.push({operation:name,sections});
  }
  return {kind:"static-openapi-drift-not-runtime-acceptance",baselineOperationCount:a.size,
    candidateOperationCount:b.size,added,removed,changed};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [base,candidate,...extra]=process.argv.slice(2);
  if(!base||!candidate||extra.length) throw Error("usage: node compare-openapi-contract.mjs BASE.json CANDIDATE.json");
  const data=compareOpenApi(...[base,candidate].map(x=>JSON.parse(fs.readFileSync(x,"utf8"))));
  process.stdout.write(JSON.stringify(data,null,2)+"\n");
  if(data.removed.length || data.changed.length) process.exitCode=2;
}
