import { createPublicKey, verify } from "node:crypto";
import { planHistoryOwnerBindings } from "./plan-history-owner-bindings.mjs";

const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
const MAX_PUBLIC_KEY_BYTES = 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const hasFields = (value, names) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const sha = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const blocked = reason => ({ report: { result: "blocked", reason }, bindings: null });

function ed25519(pem) {
  if (typeof pem !== "string" || pem.length > MAX_PUBLIC_KEY_BYTES
    || !pem.startsWith("-----BEGIN PUBLIC KEY-----\n")) return null;
  const key = createPublicKey(pem);
  return key.asymmetricKeyType === "ed25519" ? key : null;
}

function readSigned(envelope, key) {
  if (!hasFields(envelope, ["bytes", "signature"])
    || !Buffer.isBuffer(envelope.bytes) || envelope.bytes.length === 0 || envelope.bytes.length > MAX_DOCUMENT_BYTES
    || !Buffer.isBuffer(envelope.signature) || envelope.signature.length !== 64
    || !verify(null, envelope.bytes, key, envelope.signature)) return null;
  const text = decoder.decode(envelope.bytes), receipt = JSON.parse(text);
  // One encoding contract prevents different parsers from accepting a
  // duplicate key, odd numeric representation or a hidden prefix differently.
  return JSON.stringify(receipt) === text ? receipt : null;
}

// Expected scope, generation, archive and import digest are independently
// established by the operator. They must never be supplied by the envelopes
// or an HTTP caller. No generation is stored or advanced by this function.
export function verifyHistoryOwnerEvidence(input) {
  if (!hasFields(input, ["scope", "importPublicKey", "operatorPublicKey", "importReceipt", "operatorReceipt"])) {
    return blocked("invalid-verification-input");
  }
  const { scope } = input;
  if (!hasFields(scope, ["target", "generation", "archiveSha256", "importSha256"])
    || typeof scope.target !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(scope.target)
    || !Number.isSafeInteger(scope.generation) || scope.generation < 1
    || !sha(scope.archiveSha256) || !sha(scope.importSha256)) return blocked("invalid-expected-scope");
  try {
    const importer = ed25519(input.importPublicKey), operator = ed25519(input.operatorPublicKey);
    if (!importer || !operator || importer.export({type:"spki",format:"der"}).equals(operator.export({type:"spki",format:"der"}))) {
      return blocked("distinct-trust-anchors-required");
    }
    const imported = readSigned(input.importReceipt, importer);
    const approved = readSigned(input.operatorReceipt, operator);
    const shared = ["format","target","generation","archiveSha256","importSha256"];
    if (!hasFields(imported, [...shared, "importedAccounts"])
      || !hasFields(approved, [...shared, "operatorDecisions"])
      || imported.format !== "cleanpay.history-import.v1" || approved.format !== "cleanpay.history-operator.v1") {
      return blocked("invalid-signed-receipt");
    }
    if ([imported,approved].some(receipt => receipt.target !== scope.target || receipt.generation !== scope.generation
      || receipt.archiveSha256 !== scope.archiveSha256 || receipt.importSha256 !== scope.importSha256)) {
      return blocked("signed-receipt-scope-mismatch");
    }
    return planHistoryOwnerBindings({
      archiveSha256:scope.archiveSha256, importSha256:scope.importSha256,
      importedAccounts:imported.importedAccounts, operatorDecisions:approved.operatorDecisions,
    });
  } catch {
    return blocked("invalid-signed-receipt");
  }
}
