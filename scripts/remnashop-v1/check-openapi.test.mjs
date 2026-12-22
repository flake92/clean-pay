import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditOpenApi, required } from './check-openapi.mjs';

test('OpenAPI gate detects missing old operations and exact method differences', () => {
  assert.throws(() => auditOpenApi({ paths: {} }), /OpenAPI 3/);
  assert.throws(() => auditOpenApi({ openapi: '3.1.0', paths: {} }), /with paths/);
  const path = '/api/v1/public/subscription/devices/{device_id}';
  const paths = { [path]: { get: { responses: {} } } };
  const incomplete = auditOpenApi({ openapi: '3.1.0', paths });
  assert.equal(incomplete.result, 'blocked');
  assert.ok(incomplete.missing.includes('DELETE /api/v1/public/subscription/devices/{hwid}'));
  assert.ok(incomplete.missing.includes('POST /api/v1/public/auth/service-session'));
  for (const [method, requiredPath] of required) {
    const key = requiredPath.endsWith('/{hwid}') ? path : requiredPath;
    paths[key] ??= {};
    paths[key][method] = { responses: { '200': { description: 'test' } } };
  }
  const complete = auditOpenApi({ openapi: '3.1.0', paths });
  assert.equal(complete.result, 'path-method-parity-only');
  assert.deepEqual(complete.missing, []);
  assert.ok(complete.notVerified.includes('authorization'));
});
