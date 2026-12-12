import assert from 'node:assert/strict';
import test from 'node:test';
import { scanLegacyConsumers } from './scan-cleanpay-legacy-api.mjs';
import { auditOpenApi, required } from './check-openapi.mjs';

const endpoint='src/backend/integrations/remnashop/endpoint-operations.ts';
const f=(filename,code)=>({filename,code});

test('maps actual public/admin transport calls, ternary methods and dynamic payment dispatch',()=>{
  const files=[
    f(endpoint,'async function remnashopAuth(path: string) { return transport.fetchRemnashop(path, { method: "POST" }); }'),
    f('src/example.ts',[
      'const byKind={PURCHASE:"/subscription/purchase",EXTEND:"/subscription/extend"};',
      'function go(input:any) {',
      ' const path = byKind[input.kind];',
      ' remnashopValidatedRequest(path, bindRemnashopResponseContract({method:"POST" as const},decoder));',
      ' remnashopAdminRequestResult(\x60/payment-operations/${input.operation}?token=${something}\x60,{method: input.trigger?"POST":"GET"});',
      ' remnashopAuth("/auth/login", body);',
      ' const seen="/auth/should-not-match";',
      '}',
    ].join('\n')),
  ];
  const result=scanLegacyConsumers(files);
  assert.deepEqual(result.unresolved,[]);
  assert.deepEqual(result.operations.map(o=>o.operation),[
    'GET /api/v1/admin/payment-operations/{}','POST /api/v1/admin/payment-operations/{}',
    'POST /api/v1/public/auth/login','POST /api/v1/public/subscription/extend','POST /api/v1/public/subscription/purchase',
  ]);
  assert.equal(result.counts.unlistedRuntimeOperations,0);
  assert.doesNotMatch(JSON.stringify(result.operations),/token=|should-not-match/);
});

test('keeps conditional static spreads and rejects unproven options or nonliteral routes',()=>{
  const result=scanLegacyConsumers([
    f('src/example.ts',[
      'remnashopValidatedRequest("/subscription/current",{ accessToken, ...(flag?{timeoutMs:100}:{}) });',
      'remnashopValidatedRequest("/subscription/current",{ method:"GET", ...(flag?{method:"POST"}:{}) });',
      'remnashopValidatedRequest("/subscription/current",{ method:"POST", ...unknownOptions });',
      'remnashopValidatedRequest(dynamicPath,{ method:"DELETE" });',
    ].join('\n')),
  ]);
  assert.deepEqual(result.operations.map(o=>o.operation),['GET /api/v1/public/subscription/current','POST /api/v1/public/subscription/current']);
  assert.deepEqual(result.unresolved.map(o=>o.reason),['unresolved-method-or-path-shape','unresolved-path']);
});

test('reports readiness probes without pretending POST notification preference is business traffic',()=>{
  const result=scanLegacyConsumers([f('src/backend/health/checks.ts',[
    'credentialedFetch(new URL("/readyz",env.remnashopApiBaseUrl),{method:"GET"});',
    'for (const path of ["/auth/email/start","/auth/identify"]) {',
    ' credentialedFetch(\x60${env.remnashopApiBaseUrl}${path}\x60,{method:"POST"});',
    '}',
    'credentialedFetch(\x60${env.remnashopApiBaseUrl}/auth/notification-preferences\x60,{method:"POST"});',
  ].join('\n'))]);
  assert.equal(result.operations.length,0);
  assert.deepEqual(result.probeSites.map(s=>s.path),[
    '/readyz','/api/v1/public/auth/email/start','/api/v1/public/auth/identify','/api/v1/public/auth/notification-preferences',
  ]);
  assert.deepEqual(result.probeSites.map(s=>s.group),['native-probe','legacy-probe','legacy-probe','legacy-probe']);
});

test('old contract gate checks both admin recovery verbs independently',()=>{
  const paths={};
  for(const [method,path] of required) {
    (paths[path]??={})[method]={responses:{200:{description:'fixture'}}};
  }
  assert.equal(auditOpenApi({openapi:'3.1.0',paths}).checked,55);
  delete paths['/api/v1/admin/payment-operations/{operation}'].post;
  assert.deepEqual(auditOpenApi({openapi:'3.1.0',paths}).missing,['POST /api/v1/admin/payment-operations/{operation}']);
});
