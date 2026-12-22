import { createHash } from "node:crypto";

type InlineScript = Readonly<{ id: string; nonce: string; text: string }>;

const runtimePrefix = '(globalThis["TURBOPACK"] || (globalThis["TURBOPACK"] = [])).push(';
const flightInit = "(self.__next_f=self.__next_f||[]).push([0])";
const flightPrefix = "self.__next_f.push(";
const maximumScriptBytes = 128 * 1024;

export function assertCandidateOfflineCompilerEvidence(
  scripts: readonly InlineScript[],
  blockedHashes: readonly string[],
) {
  function fail(): never {
    throw new Error("Candidate offline inline CSP evidence does not match the blocked Next.js output.");
  }
  if (scripts.length !== 8 || blockedHashes.length !== scripts.length
    || scripts.some(({ nonce, text }) => nonce !== "" || Buffer.byteLength(text) > maximumScriptBytes)) {
    fail();
  }
  const [bootstrap, initial, ...frames] = scripts;
  if (bootstrap.id !== "_R_" || !bootstrap.text.startsWith(runtimePrefix)
    || !bootstrap.text.endsWith(");") || initial.id !== "" || initial.text !== flightInit) fail();
  let payload: { otherChunks: unknown; runtimeModuleIds: unknown };
  try {
    payload = JSON.parse(bootstrap.text.slice(runtimePrefix.length, -2));
  } catch {
    fail();
  }
  if (!payload || Object.keys(payload).sort().join(",") !== "otherChunks,runtimeModuleIds"
    || !Array.isArray(payload.otherChunks) || payload.otherChunks.length < 1
    || payload.otherChunks.length > 64 || payload.otherChunks.some((entry) => (
      typeof entry !== "string" || !/^static\/chunks\/[A-Za-z0-9_-]+\.js$/.test(entry)
    )) || !Array.isArray(payload.runtimeModuleIds) || payload.runtimeModuleIds.length < 1
    || payload.runtimeModuleIds.length > 64 || payload.runtimeModuleIds.some((entry) => (
      !Number.isSafeInteger(entry) || entry < 0
    ))) fail();
  for (const { id, text } of frames) {
    if (id !== "" || !text.startsWith(flightPrefix) || !text.endsWith(")")) fail();
    let value: unknown;
    try {
      value = JSON.parse(text.slice(flightPrefix.length, -1));
    } catch {
      fail();
    }
    if (!Array.isArray(value) || value.length !== 2 || value[0] !== 1
      || typeof value[1] !== "string" || value[1].length === 0) fail();
  }
  const hashes = scripts.map(({ text }) => createHash("sha256").update(text).digest("base64")).sort();
  if (JSON.stringify(hashes) !== JSON.stringify([...blockedHashes].sort())) fail();
}

export function isAnonymousInstallHarnessWarning(
  liveReplay: boolean,
  pageUrl: string,
  type: string,
  message: string,
) {
  if (!liveReplay || type !== "warning" || message !== "Service Worker registration blocked by Playwright") {
    return false;
  }
  try {
    return new URL(pageUrl).pathname === "/install";
  } catch {
    return false;
  }
}
