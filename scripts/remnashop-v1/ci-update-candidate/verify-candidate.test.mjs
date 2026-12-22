import assert from "node:assert/strict";
import { test } from "node:test";
import { readCandidate } from "./verify-candidate.mjs";

const baseline = { tag: "v1.2.1", sha: "1".repeat(40), revision: "1069" };
const candidate = { tag: "v1.10.0", sha: "2".repeat(40), revision: "2000" };

test("an empty candidate does not schedule an upgrade", () => {
  assert.deepEqual(readCandidate({ baseline, candidate: null }), { baseline, candidate: null });
});

test("version comparison is numeric and requires immutable distinct SHAs", () => {
  assert.equal(readCandidate({ baseline, candidate }).candidate.tag, "v1.10.0");
  assert.throws(() => readCandidate({ baseline, candidate: {...candidate, tag: "v1.1.9"} }));
  assert.throws(() => readCandidate({ baseline, candidate: {...candidate, tag: baseline.tag} }));
  assert.throws(() => readCandidate({ baseline, candidate: {...candidate, sha: baseline.sha} }));
});

test("rejects prereleases, short or malformed refs and unsafe revision", () => {
  for (const invalid of [
    {...candidate, tag: "v1.3.0-rc.1"}, {...candidate, tag: "refs/heads/main"},
    {...candidate, sha: "abc123"}, {...candidate, sha: "not-an-object"},
    {...candidate, revision: "1234\nready=true"},
  ]) assert.throws(() => readCandidate({baseline,candidate:invalid}));
});
