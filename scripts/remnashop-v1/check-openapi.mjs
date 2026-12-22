import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// RemnaShop fork 57a6c39 public API plus admin methods used by Clean Pay.
// A route being present is necessary, not sufficient, for a compatible adapter.
const groups = {
  '/api/v1/public/auth': {
    get: ['/me', '/notification-preferences'],
    patch: ['/notification-preferences'],
    post: ['/identify', '/service-session', '/register', '/login', '/email/start',
      '/email/complete', '/refresh', '/logout', '/telegram', '/telegram/webapp',
      '/telegram/link', '/change-password', '/password/request-reset',
      '/password/confirm-reset', '/email/change', '/email/request-verification', '/email/confirm'],
  },
  '/api/v1/public/auth/notifications': {
    get: ['/push/key', '/push/subscription', '/feed', '/feed/unread', '/feed/{item_id}/media'],
    post: ['/push/subscription', '/push/subscription/delete', '/feed/read', '/unsubscribe'],
  },
  '/api/v1/public/subscription': {
    get: ['/current', '/transactions', '/capabilities', '/transactions/page',
      '/transactions/by-id/{payment_id}', '/payment-operations/{operation}', '/devices',
      '/change-quote', '/gifts', '/offers'],
    post: ['/payment-operations/{operation}', '/reissue', '/promocode', '/promocode/preview',
      '/trial', '/trial/purchase', '/purchase', '/gift/purchase', '/extend'],
    delete: ['/devices/{hwid}', '/devices'],
  },
  '/api/v1/public': { get: ['/plans/public', '/referral/program'] },
  '/api/v1/admin': { get: ['/payment-operations/{operation}'], post: ['/users/merge','/payment-operations/{operation}'] },
};

export const required = Object.entries(groups).flatMap(([prefix, methods]) =>
  Object.entries(methods).flatMap(([method, paths]) =>
    paths.map((path) => Object.freeze([method, prefix + path])),
  ),
);
Object.freeze(required);
const normalizePath = (path) => path.replace(/\{[^/{}]+\}/g, '{}');
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function auditOpenApi(document) {
  if (!object(document) || !/^3\./.test(document.openapi ?? '') || !object(document.paths)
    || Object.keys(document.paths).length === 0) {
    throw new Error('Expected an OpenAPI 3 document with paths');
  }
  const candidates = new Map();
  for (const [path, item] of Object.entries(document.paths)) {
    if (!object(item)) continue;
    const normalized = normalizePath(path);
    const found = candidates.get(normalized) ?? new Set();
    for (const method of Object.keys(item)) {
      if (object(item[method]) && object(item[method].responses)) found.add(method);
    }
    candidates.set(normalized, found);
  }
  const missing = required.filter(([method, path]) =>
    !candidates.get(normalizePath(path))?.has(method),
  ).map(([method, path]) => `${method.toUpperCase()} ${path}`);
  return {
    result: missing.length ? 'blocked' : 'path-method-parity-only',
    checked: required.length, missing,
    notVerified: ['authorization', 'schemas', 'status-codes', 'side-effects', 'runtime-behavior'],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error();
    // Local staging export only. Do not enable Swagger in production.
    const report = auditOpenApi(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')));
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.missing.length ? 2 : 0;
  } catch {
    console.error('Usage: check-openapi.mjs <local staging OpenAPI 3 JSON file>');
    process.exitCode = 1;
  }
}
