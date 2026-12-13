import { createHash } from "node:crypto";

type Actor = { accountId: number; origin: string; stillCurrent: () => Promise<boolean> };
export type OwnedGiftBinding = Readonly<{
  accountId: number; origin: string; subscriptionId: number; panelId: number; journalPanelId: string;
}>;
export type GiftSnapshot = Readonly<{
  panelId: number; revision: string; expiresAtMs: number; state: "ACTIVE" | "INACTIVE";
}>;
export type GiftIntent = Readonly<{
  binding: OwnedGiftBinding; before: GiftSnapshot; operationId: string; nonce: string; targetExpiryMs: number; quoteHash: string;
}>;
type ReserveResult = "DISPATCH_ONCE" | "RECORDED" | "DO_NOT_RESEND" | "NOT_AVAILABLE";
type Inputs = Readonly<{ subscriptionId: number; operationId: string; nonce: string; digest: string }>;
type Outcome = "UNAFFECTED" | "NOT_AVAILABLE" | "PENDING" | "RECORDED" | "UNAUTHORIZED";
export type GiftDispatchPorts = {
  // Trusted, owner-qualified server lookup, never supplied by a browser.
  locate: (actor: Pick<Actor, "origin" | "accountId">, subscriptionId: number) => Promise<OwnedGiftBinding | null>;
  // Reads an existing claim from the committed journal by the exact actor, binding, operation and code digest.
  // Never infer prior delivery from a panel revision or expiry.
  findExisting: (binding: OwnedGiftBinding, operationId: string, digest: string) => Promise<"RECORDED" | "PENDING" | "NOT_AVAILABLE" | null>;
  snapshot: (panelId: number) => Promise<GiftSnapshot | null>;
  // DISPATCH_ONCE only after commit; a lost response must also prevent retries.
  reserve: (intent: GiftIntent, digest: string) => Promise<ReserveResult>;
  // Must enforce the expected revision at mutation (e.g. a real CAS or exclusive fixture).
  // This contract is not implemented by a general stock SDK call.
  extendIfUnchanged: (intent: GiftIntent) => Promise<void>;
  hold: (intent: GiftIntent) => Promise<void>;
};

const isPgId = (v: number) => Number.isSafeInteger(v) && v >= 1 && v <= 2147483647;
const uuid = (v: string) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(v);
const hash = (v: string) => /^[a-f0-9]{64}$/u.test(v);
const sameBinding = (a: OwnedGiftBinding | null, b: OwnedGiftBinding) => a !== null &&
  a.origin === b.origin && a.accountId === b.accountId && a.subscriptionId === b.subscriptionId &&
  a.panelId === b.panelId && a.journalPanelId === b.journalPanelId;
const sameSnapshot = (a: GiftSnapshot | null, b: GiftSnapshot) => a !== null &&
  a.panelId === b.panelId && a.revision === b.revision && a.expiresAtMs === b.expiresAtMs && a.state === b.state;
const dayMs = 86_400_000;

function httpsOrigin(value: string) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.origin === value;
  } catch { return false; }
}

/** Internal staging contract only; unwired, without defaults or a production transport. */
export async function dispatchOwnedStagingGift(
  actor: Actor, input: Inputs, ports: GiftDispatchPorts, now: number,
): Promise<Outcome> {
  if (!isPgId(actor.accountId) || !httpsOrigin(actor.origin) || !isPgId(input.subscriptionId) ||
      !uuid(input.operationId) || !uuid(input.nonce) || !hash(input.digest) || !Number.isSafeInteger(now)) return "NOT_AVAILABLE";
  let intent: GiftIntent | undefined;
  let reservationRequested = false;
  try {
    if (!await actor.stillCurrent()) return "UNAUTHORIZED";
    const found = await ports.locate({ origin: actor.origin, accountId: actor.accountId }, input.subscriptionId);
    if (!found || found.accountId !== actor.accountId || found.origin !== actor.origin ||
        found.subscriptionId !== input.subscriptionId || !isPgId(found.panelId) || !uuid(found.journalPanelId)) return "NOT_AVAILABLE";
    const binding = { ...found };
    const existing = await ports.findExisting(binding, input.operationId, input.digest);
    if (existing !== null) return await actor.stillCurrent() ? existing : "UNAUTHORIZED";
    const seen = await ports.snapshot(binding.panelId);
    if (!seen || seen.panelId !== binding.panelId || seen.state !== "ACTIVE" || !hash(seen.revision) ||
        !Number.isSafeInteger(seen.expiresAtMs) || seen.expiresAtMs <= now) return "NOT_AVAILABLE";
    const before = { ...seen };
    const targetExpiryMs = before.expiresAtMs + 30 * dayMs;
    if (!Number.isSafeInteger(targetExpiryMs) || !Number.isFinite(new Date(targetExpiryMs).getTime())) return "NOT_AVAILABLE";
    const quoteHash = createHash("sha256").update(JSON.stringify([
      "cleanpay-owned-gift-30d-v1", binding.origin, binding.accountId, binding.subscriptionId,
      binding.panelId, binding.journalPanelId, before.revision, before.expiresAtMs, targetExpiryMs,
    ])).digest("hex");
    intent = { binding, before, operationId: input.operationId, nonce: input.nonce, targetExpiryMs, quoteHash };
    if (!await actor.stillCurrent()) return "UNAUTHORIZED";
    reservationRequested = true;
    const status = await ports.reserve(intent, input.digest);
    if (status === "RECORDED") return await actor.stillCurrent() ? "RECORDED" : "UNAUTHORIZED";
    if (status === "NOT_AVAILABLE") return "NOT_AVAILABLE";
    if (status !== "DISPATCH_ONCE") return "PENDING";
    const currentBinding = await ports.locate({ origin: actor.origin, accountId: actor.accountId }, input.subscriptionId);
    if (sameBinding(currentBinding, binding) && sameSnapshot(await ports.snapshot(binding.panelId), before) &&
        await actor.stillCurrent()) await ports.extendIfUnchanged(intent);
    // No dispatch response serves as confirmation; separate readback owns that decision.
    await ports.hold(intent);
    return "PENDING";
  } catch {
    // Includes a potentially committed reservation whose response was lost.
    // The durable journal must fence retries even when hold itself fails.
    if (reservationRequested && intent) {
      try { await ports.hold(intent); } catch { /* leave dispatch fenced */ }
      return "PENDING";
    }
    return "UNAFFECTED";
  }
}
