import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  assertStaticCspSidecarContract,
  projectCandidateOfflineCspObservations,
} from "../console-policy";
import {
  assertCandidateOfflineCompilerEvidence,
  isAnonymousInstallHarnessWarning,
} from "../public-csp-evidence";

const scripts = [
  '(globalThis["TURBOPACK"] || (globalThis["TURBOPACK"] = [])).push({"otherChunks":["static/chunks/a23.js"],"runtimeModuleIds":[94553]});',
  "(self.__next_f=self.__next_f||[]).push([0])",
  ...Array.from({ length: 6 }, (_value, index) => "self.__next_f.push([1," + JSON.stringify("frame-" + index) + "])"),
].map((text, index) => ({ id: index === 0 ? "_R_" : "", nonce: "", text }));
const fingerprints = scripts.map(({ text }) => createHash("sha256").update(text).digest("base64"));
const events = (chunks: number, inline: number) => [
  ...Array<string>(chunks).fill("blocked-static-chunk"),
  ...Array<string>(inline).fill("blocked-inline-script"),
].map((kind, order) => ({ kind, order }));

test("candidate offline requires exact compiler shape and every real blocked script fingerprint", () => {
  expect(() => assertStaticCspSidecarContract("/offline", events(12, 8), "candidate", [scripts, fingerprints]))
    .not.toThrow();
  expect(() => assertStaticCspSidecarContract("/offline", events(12, 8), "candidate"))
    .toThrow("provenance evidence is missing");
  expect(() => assertStaticCspSidecarContract("/offline", events(12, 8), "baseline")).toThrow();
  expect(() => assertStaticCspSidecarContract("/offline", events(12, 2), "baseline")).not.toThrow();
  expect(() => assertCandidateOfflineCompilerEvidence(scripts, [...fingerprints.slice(0, 7), fingerprints[0]]))
    .toThrow("does not match");
  expect(() => assertCandidateOfflineCompilerEvidence(
    [...scripts.slice(0, 7), { ...scripts[7], text: scripts[7].text + ";0" }], fingerprints,
  )).toThrow("does not match");
});

test("candidate offline ignores only arrival interleaving of verified CSP observations", () => {
  const shuffled = [...events(12, 8)].reverse().map(({ kind }, order) => ({ kind, order }));
  expect(() => assertStaticCspSidecarContract("/offline", shuffled, "candidate", [scripts, fingerprints]))
    .not.toThrow();
  expect(projectCandidateOfflineCspObservations(shuffled)).toEqual(events(12, 8));
  expect(() => assertStaticCspSidecarContract(
    "/offline", [...shuffled.slice(0, -1), { ...shuffled[19], order: 0 }],
    "candidate", [scripts, fingerprints],
  )).toThrow("consecutive observation indexes");
  expect(() => assertStaticCspSidecarContract("/offline", events(11, 9), "candidate", [scripts, fingerprints]))
    .toThrow("exactly 12");
  const shuffledBaseline = [...events(12, 2)].reverse().map(({ kind }, order) => ({ kind, order }));
  expect(() => assertStaticCspSidecarContract("/offline", shuffledBaseline, "baseline"))
    .toThrow("capture order");
});

test("candidate install expects no blocked scripts, while baseline remains pinned", () => {
  expect(() => assertStaticCspSidecarContract("/install", [], "candidate")).not.toThrow();
  expect(() => assertStaticCspSidecarContract("/install", events(12, 2), "candidate"))
    .toThrow("must not have blocked scripts");
  expect(() => assertStaticCspSidecarContract("/install", events(12, 2), "baseline")).not.toThrow();
});

test("recognizes only the live install harness warning", () => {
  const warning = "Service Worker registration blocked by Playwright";
  expect(isAnonymousInstallHarnessWarning(true, "https://example.test/install", "warning", warning))
    .toBe(true);
  for (const [live, url, type, message] of [
    [false, "https://example.test/install", "warning", warning],
    [true, "https://example.test/offline", "warning", warning],
    [true, "https://example.test/install", "error", warning],
    [true, "https://example.test/install", "warning", warning + "!"],
  ] as const) {
    expect(isAnonymousInstallHarnessWarning(live, url, type, message)).toBe(false);
  }
});
