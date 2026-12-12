import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const fixtureGiftEnvelope = z.object({
  version: z.literal("fixture-checkout-v1"), handle: z.string().regex(/^[a-f0-9]{64}$/u),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/u), tag: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
  sealed: z.string().regex(/^[A-Za-z0-9_-]{2,171}$/u),
}).strict();
type Scope = Readonly<{ origin: string; ownerId: number; operationId: string; externalId: string }>;
type Keys = Readonly<{ encrypt: Buffer; lookup: Buffer }>;

export function fixtureGiftKeys(encrypt: string, lookup: string): Keys | null {
  const pattern = /^[A-Za-z0-9_-]{43}$/u;
  if (!pattern.test(encrypt) || !pattern.test(lookup)) return null;
  const e = Buffer.from(encrypt, "base64url"), l = Buffer.from(lookup, "base64url");
  if (e.length !== 32 || l.length !== 32 || e.toString("base64url") !== encrypt
    || l.toString("base64url") !== lookup || timingSafeEqual(e, l)) return null;
  return { encrypt: e, lookup: l };
}

function binding(scope: Scope) {
  const origin = new URL(scope.origin);
  if (origin.protocol !== "https:" || origin.origin !== scope.origin || !Number.isInteger(scope.ownerId)
    || scope.ownerId <= 0 || scope.ownerId > 2147483647
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(scope.operationId)
    || scope.externalId !== "fixture-" + scope.operationId) throw new TypeError("Invalid fixture envelope binding");
  return Buffer.from(JSON.stringify(["cleanpay:gifts:fixture-checkout-v1",scope.origin,scope.ownerId,scope.operationId,scope.externalId]));
}

const allowedCode = /^[\x21-\x7e]{1,128}$/u;

function codeHandle(code: string, scope: Pick<Scope, "origin">, keys: Keys) {
  return createHmac("sha256", keys.lookup).update("cleanpay:gift:fixture-lookup:v1\0").update(scope.origin).update("\0").update(code).digest();
}

export function sealFixtureGift(code: string, scope: Scope, keys: Keys) {
  if (!allowedCode.test(code)) throw new TypeError("Invalid fixture gift code");
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keys.encrypt, nonce, { authTagLength: 16 });
  c.setAAD(binding(scope));
  const sealed = Buffer.concat([c.update(code, "utf8"),c.final()]);
  return { version: "fixture-checkout-v1" as const, handle: codeHandle(code,scope,keys).toString("hex"),
    nonce: nonce.toString("base64url"), tag: c.getAuthTag().toString("base64url"), sealed: sealed.toString("base64url") };
}

export function openFixtureGift(envelope: unknown, scope: Scope, keys: Keys) {
  try {
    const { handle, nonce, tag, sealed } = fixtureGiftEnvelope.parse(envelope);
    const n = Buffer.from(nonce,"base64url"), t = Buffer.from(tag,"base64url"), s = Buffer.from(sealed,"base64url");
    if (n.length !== 12 || t.length !== 16 || n.toString("base64url") !== nonce
      || t.toString("base64url") !== tag || s.toString("base64url") !== sealed) return null;
    const c = createDecipheriv("aes-256-gcm", keys.encrypt, n, { authTagLength: 16 });
    c.setAAD(binding(scope));
    c.setAuthTag(t);
    const code = Buffer.concat([c.update(s),c.final()]).toString("utf8");
    return allowedCode.test(code) && timingSafeEqual(codeHandle(code,scope,keys),Buffer.from(handle,"hex")) ? code : null;
  } catch { return null; }
}

export function fixtureGiftClaimDigest(code: string, origin: string, keys: Keys) {
  try {
    if (!allowedCode.test(code) || new URL(origin).origin !== origin || !origin.startsWith("https://")) return null;
    return codeHandle(code,{origin},keys).toString("hex");
  } catch { return null; }
}
