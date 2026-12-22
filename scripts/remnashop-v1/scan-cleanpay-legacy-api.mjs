import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { required } from './check-openapi.mjs';

const transportFile = 'src/backend/integrations/remnashop/request-transport.ts';
const endpointFile = 'src/backend/integrations/remnashop/endpoint-operations.ts';
const healthFile = 'src/backend/health/checks.ts';
const pref = { public: '/api/v1/public', admin: '/api/v1/admin' };
const publicCalls = new Set(['fetchRemnashop','remnashopValidatedRequest','remnashopRequest','remnashopRequestResult']);
const adminCalls = new Set(['fetchRemnashopAdmin','remnashopAdminRequestResult']);
const methodNames = new Set(['GET','POST','PATCH','DELETE','PUT','HEAD','OPTIONS']);
const normalize = p => p.replace(/\{[^/{}]+\}/gu,'{}');
const contractKeys = new Set(required.map(([method,p]) => method.toUpperCase()+' '+normalize(p)));
const uniq = xs => [...new Set(xs)];
const compare = (a,b) => a.localeCompare(b,'en');
const simpleName = node => ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : '';
function callName(node) {
  return ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) ? node.name.text : '';
}
function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node))) node=node.expression;
  return node;
}
function scope(node) {
  while (node && !ts.isSourceFile(node) && !ts.isBlock(node) && !ts.isForOfStatement(node)) node=node.parent;
  return node;
}
function contains(node, child) { return node && node.pos<=child.pos && node.end>=child.end; }

function analyzeFile(filename, code, authTransportMethod) {
  const file=ts.createSourceFile(filename,code,ts.ScriptTarget.Latest,true);
  const defs=new Map(), calls=[], issues=[];
  const fileName=file.fileName;
  function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const)) {
      const defsForName=defs.get(node.name.text)??[];
      defsForName.push(node);
      defs.set(node.name.text,defsForName);
    }
    if(ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node,collect);
  }
  collect(file);
  const where=node=>({file:fileName,line:file.getLineAndCharacterOfPosition(node.getStart(file)).line+1});
  for (const diagnostic of file.parseDiagnostics) {
    issues.push({file:fileName,line:file.getLineAndCharacterOfPosition(diagnostic.start??0).line+1,reason:'syntax-error'});
  }

  function definition(node) {
    const matches=(defs.get(node.text)??[]).filter(d=>d.pos<node.pos&&contains(scope(d),node));
    const ordered=matches.sort((a,b)=>scope(b).pos-scope(a).pos);
    if(ordered.length>1&&scope(ordered[0])===scope(ordered[1])) return undefined;
    return ordered[0]?.initializer;
  }

  function possibilities(input, kind, depth=0) {
    const n=unwrap(input);
    if(!n || depth>9)return null;
    if(ts.isStringLiteralLike(n))return [n.text];
    if(ts.isIdentifier(n))return possibilities(definition(n),kind,depth+1);
    if(ts.isConditionalExpression(n)){
      const a=possibilities(n.whenTrue,kind,depth+1), b=possibilities(n.whenFalse,kind,depth+1);
      return a&&b ? uniq([...a,...b]) : null;
    }
    if(kind==='path'&&ts.isTemplateExpression(n)){
      if(!n.head.text.startsWith('/'))return null;
      let path=n.head.text;
      for(const span of n.templateSpans){
        if(path.includes('?'))break;
        path+='{}'+span.literal.text;
      }
      return [path];
    }
    if(kind==='path'&&ts.isElementAccessExpression(n)&&ts.isIdentifier(n.expression)){
      const map=unwrap(definition(n.expression));
      if(!map || !ts.isObjectLiteralExpression(map) || !map.properties.every(ts.isPropertyAssignment))return null;
      const key=unwrap(n.argumentExpression);
      const subset=key&&ts.isStringLiteralLike(key)?map.properties.filter(p=>simpleName(p.name)===key.text):map.properties;
      const values=subset.map(p=>possibilities(p.initializer,kind,depth+1));
      return values.length>0&&values.every(Boolean)?uniq(values.flat()):null;
    }
    return null;
  }

  function methodOptions(input,depth=0){
    if(!input)return [''];
    const n=unwrap(input);
    if(!n||depth>9)return null;
    if(ts.isCallExpression(n)&&callName(n.expression)==='bindRemnashopResponseContract')return methodOptions(n.arguments[0],depth+1);
    if(ts.isIdentifier(n)){const def=definition(n);return def?methodOptions(def,depth+1):null;}
    if(ts.isConditionalExpression(n)){
      const a=methodOptions(n.whenTrue,depth+1), b=methodOptions(n.whenFalse,depth+1);
      return a&&b?uniq([...a,...b]):null;
    }
    if(!ts.isObjectLiteralExpression(n))return null;
    let active=[''];
    for(const entry of n.properties){
      if(ts.isSpreadAssignment(entry)){
        const extra=methodOptions(entry.expression,depth+1);
        if(!extra)return null;
        active=uniq(active.flatMap(previous=>extra.map(next=>next||previous)));
        continue;
      }
      if(!entry.name||ts.isComputedPropertyName(entry.name))return null;
      if(simpleName(entry.name)!=='method')continue;
      if(!ts.isPropertyAssignment(entry))return null;
      const result=possibilities(entry.initializer,'method');
      if(!result?.every(v=>methodNames.has(v)))return null;
      active=result;
    }
    return active;
  }
  function methods(input){
    const checked=methodOptions(input);
    return checked&&uniq(checked.map(v=>v||'GET'));
  }

  function owner(call) {
    let n=call.parent;
    while(n && !ts.isSourceFile(n)){
      if(ts.isFunctionDeclaration(n))return n.name?.text;
      n=n.parent;
    }
    return null;
  }
  function directProbe(call) {
    const n=unwrap(call.arguments[0]);
    if(!n)return null;
    if(ts.isNewExpression(n)&&callName(n.expression)==='URL'){
      const second=n.arguments?.[1];
      if(second&&ts.isPropertyAccessExpression(second)&&second.name.text==='remnashopApiBaseUrl'){
        const first=possibilities(n.arguments[0],'path');
        return first?.every(p=>p.startsWith('/'))?{paths:first,group:'native-probe'}:{paths:null,group:'native-probe'};
      }
      return null;
    }
    if(!ts.isTemplateExpression(n))return null;
    const head=n.templateSpans[0];
    const expression=head&&unwrap(head.expression);
    if(!expression||!ts.isPropertyAccessExpression(expression)||!['remnashopApiBaseUrl','remnashopAdminApiBaseUrl'].includes(expression.name.text))return null;
    if(n.head.text!=='')return {paths:null,group:'legacy-probe'};
    if(n.templateSpans.length===1)return {paths:[pref[expression.name.text.includes('Admin')?'admin':'public']+head.literal.text],group:'legacy-probe'};
    const tail=n.templateSpans[1];
    if(n.templateSpans.length!==2||head.literal.text!==''||tail.literal.text!==''||!ts.isIdentifier(tail.expression))return {paths:null,group:'legacy-probe'};
    let iter=call.parent;
    while(iter&&!ts.isForOfStatement(iter))iter=iter.parent;
    const loop=iter?.initializer;
    const expr=iter?.expression;
    if(!loop||!ts.isVariableDeclarationList(loop)||loop.declarations.length!==1
      ||simpleName(loop.declarations[0].name)!==tail.expression.text||!expr||!ts.isArrayLiteralExpression(expr))return {paths:null,group:'legacy-probe'};
    const values=expr.elements.map(e=>possibilities(e,'path'));
    return {paths:values.every(x=>x?.length===1)?values.flat().map(p=>pref.public+p):null,group:'legacy-probe'};
  }

  const records=[];
  const wrapperMethods=[];
  for(const call of calls){
    const name=callName(call.expression);
    if(fileName===transportFile&&name!=='credentialedFetch')continue;
    let group='legacy-runtime', prefix, paths, verbs;
    if(name==='remnashopAuth'){
      prefix=pref.public;
      paths=possibilities(call.arguments[0],'path');
      verbs=authTransportMethod;
    } else if(publicCalls.has(name)||adminCalls.has(name)){
      prefix=publicCalls.has(name)?pref.public:pref.admin;
      if(fileName===endpointFile&&name==='fetchRemnashop'&&owner(call)==='remnashopAuth'
        &&call.arguments[0]&&ts.isIdentifier(call.arguments[0])&&call.arguments[0].text==='path'){
        wrapperMethods.push(methods(call.arguments[1]));
        continue;
      }
      paths=possibilities(call.arguments[0],'path');
      verbs=methods(call.arguments[1]);
    } else if(name==='credentialedFetch'&&fileName===healthFile){
      const probe=directProbe(call);
      if(!probe)continue;
      ({paths,group}=probe);
      prefix='';
      verbs=methods(call.arguments[1]);
    } else continue;
    if(!paths?.length||!verbs?.length||paths.some(p=>!/^\/[A-Za-z0-9_{}?\/-]+$/u.test(p.split('?',1)[0]))){
      issues.push({...where(call),reason:!paths?.length?'unresolved-path':'unresolved-method-or-path-shape',call:name});
      continue;
    }
    for(const verb of verbs)for(const route of paths){
      records.push({...where(call),group,method:verb,path:prefix+normalize(route.split('?',1)[0])});
    }
  }
  return {records,issues,wrapperMethods};
}

export function scanLegacyConsumers(files){
  const wrapper=files.find(f=>f.filename===endpointFile);
  const method=wrapper?analyzeFile(wrapper.filename,wrapper.code,null).wrapperMethods:[];
  const authMethod=method.length===1&&method[0]?.length===1?method[0]:null;
  const scanned=files.map(f=>analyzeFile(f.filename,f.code,authMethod));
  const records=scanned.flatMap(s=>s.records);
  const unresolved=scanned.flatMap(s=>s.issues);
  const called=new Map();
  for(const record of records.filter(r=>r.group==='legacy-runtime')){
    const key=record.method+' '+record.path;
    if(!called.has(key))called.set(key,[]);
    const site=record.file+':'+record.line;
    if(!called.get(key).includes(site))called.get(key).push(site);
  }
  const operations=[...called].sort(([a],[b])=>compare(a,b)).map(([operation,sites])=>({operation,sites,listed:contractKeys.has(operation)}));
  return {result:unresolved.length?'review-unresolved-calls':'static-callsite-inventory-only',
    counts:{files:files.length,uniqueLegacyRuntimeOperations:operations.length,unresolved:unresolved.length,
      unlistedRuntimeOperations:operations.filter(r=>!r.listed).length,contractListed:contractKeys.size},
    operations,probeSites:records.filter(r=>r.group!=='legacy-runtime'),unresolved,
    contractOnly:[...contractKeys].filter(k=>!called.has(k)).sort(compare),
    limits:['static recognized calls only','no dynamic or runtime reachability proof','no response/auth parity']};
}

async function sourceTree(dir, base, out=[]){
  for(const entry of await fs.readdir(dir,{withFileTypes:true})){
    if(entry.isSymbolicLink())continue;
    const p=path.join(dir,entry.name);
    if(entry.isDirectory())await sourceTree(p,base,out);
    else if(entry.isFile()&&/\.(?:ts|tsx)$/u.test(entry.name)&&!/\.d\.ts$/u.test(entry.name)){
      await using handle=await fs.open(p);
      const meta=await handle.stat();
      if(meta.size>2_000_000||out.length>=10_000)throw new RangeError('Static source cap exceeded');
      out.push({filename:path.relative(base,p).split(path.sep).join('/'),code:await handle.readFile('utf8')});
    }
  }
  return out.sort((a,b)=>compare(a.filename,b.filename));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    if(process.argv.length!==2)throw new Error();
    const base=process.cwd();
    const report=scanLegacyConsumers(await sourceTree(path.join(base,'src'),base));
    console.log(JSON.stringify(report,null,2));
    process.exitCode=report.unresolved.length?2:0;
  }catch{
    console.error('Run scan-cleanpay-legacy-api.mjs from the CleanPay repository root.');
    process.exitCode=1;
  }
}
