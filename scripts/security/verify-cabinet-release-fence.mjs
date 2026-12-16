import assert from "node:assert/strict";

const target = new URL(process.argv[2] ?? "");
const publicOrigin = new URL(process.argv[3] ?? "").origin;
assert.equal(target.protocol, "http:");
assert.equal(target.hostname, "127.0.0.1");
assert.equal(target.pathname, "/");

async function ask(path, method = "GET") {
  return fetch(new URL(path, target), {
    method,
    headers: method === "GET" ? {} : { origin: publicOrigin, "sec-fetch-site": "same-origin" },
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
}

for (const path of ["/cabinet", "/cabinet?native=connect"]) {
  const response = await ask(path);
  const location = response.headers.get("location");
  assert.equal(response.status, 307, path);
  assert.ok(location, path);
  assert.equal(new URL(location, target).pathname, "/login", path);
  assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/u, path);
  await response.body?.cancel();
  console.log(`PASS ${path}: anonymous visitors still go to legacy login`);
}

const routes = [
  ["POST", "/auth/v1/email/request-code"],
  ["POST", "/auth/v1/email/verify"],
  ["POST", "/auth/v1/session"],
  ["PATCH", "/auth/v1/session"],
  ["DELETE", "/auth/v1/session"],
  ["POST", "/auth/v1/session/subscriptions"],
  ["POST", "/auth/v1/session/subscriptions/connect"],
];
for (const [method, path] of routes) {
  const response = await ask(path, method);
  const label = `${method} ${path}`;
  assert.equal(response.status, 404, label);
  assert.equal(response.headers.get("set-cookie"), null, label);
  assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/u, label);
  assert.equal(await response.text(), "", label);
  console.log(`PASS ${label}: preview flag does not enable this production route`);
}
