export type GiftInvoiceScope = Readonly<{
  origin: string;
  ownerId: number;
  operationId: string;
  quoteHash: string;
  minor: bigint;
  currency: string;
  providerAccount: string;
}>;

type Intent = { decision: "SEND_ONCE" | "CONFLICT" | "DO_NOT_RESEND" }
  | { decision: "REPLAY"; externalId: string };

type Invoice = { externalId: string; minor: bigint; currency: string; providerAccount: string };

type Outcome = { status: "pending"; externalId: string }
  | { status: "unavailable" | "unauthorized" | "conflict" | "verification-pending" };

export type NativeGiftInvoicePorts = {
  // Resolve only the server-side offer for the verified owner and requested
  // operation. A browser never provides the amount or provider account.
  loadTrustedQuote: () => Promise<(GiftInvoiceScope & { validUntil: number }) | null>;
  isCurrent: (actor: { origin: string; ownerId: number }) => Promise<boolean>;
  now: () => number;
  reserveCommitted: (scope: GiftInvoiceScope) => Promise<Intent>;
  createInvoiceOnce: (scope: GiftInvoiceScope) => Promise<Invoice>;
  bind: (scope: GiftInvoiceScope, externalId: string) => Promise<boolean>;
  hold: (scope: GiftInvoiceScope) => Promise<boolean>;
};

const externalIsValid = (s: string) => /^[A-Za-z0-9._:-]{1,128}$/u.test(s);

function validScope(scope: GiftInvoiceScope) {
  try {
    const origin = new URL(scope.origin);
    return origin.protocol === "https:" && origin.origin === scope.origin
      && /^[a-z0-9.-]{1,253}$/u.test(origin.hostname)
      && Number.isInteger(scope.ownerId) && scope.ownerId > 0 && scope.ownerId <= 2147483647
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(scope.operationId)
      && /^[0-9a-f]{64}$/u.test(scope.quoteHash)
      && typeof scope.minor === "bigint" && scope.minor > 0n && scope.minor <= 9223372036854775807n
      && /^[A-Z]{3}$/u.test(scope.currency) && /^[A-Za-z0-9._:-]{1,80}$/u.test(scope.providerAccount);
  } catch {
    return false;
  }
}

/** Internal staged orchestration, not a payment or settlement endpoint. */
export async function startNativeGiftInvoice(
  actor: { origin: string; ownerId: number },
  operationId: string,
  ports: NativeGiftInvoicePorts,
): Promise<Outcome> {
  let quote;
  try {
    if (!await ports.isCurrent(actor)) return { status: "unauthorized" };
    quote = await ports.loadTrustedQuote();
  } catch {
    return { status: "unavailable" };
  }
  if (!quote || !Number.isSafeInteger(quote.validUntil)
    || quote.origin !== actor.origin || quote.ownerId !== actor.ownerId
    || quote.operationId !== operationId || !validScope(quote)) return { status: "unavailable" };
  const { origin, ownerId, quoteHash, minor, currency, providerAccount } = quote;
  const scope = Object.freeze({ origin, ownerId, operationId, quoteHash, minor, currency, providerAccount });
  const held = async (): Promise<Outcome> => {
    try { await ports.hold(scope); } catch { /* committed intent already forbids retry */ }
    return { status: "verification-pending" };
  };
  const quoteIsCurrent = () => { const now = ports.now(); return Number.isSafeInteger(now) && now < quote.validUntil; };
  let reservation;
  try {
    if (!quoteIsCurrent()) return { status: "unavailable" };
    if (!await ports.isCurrent(actor)) return { status: "unauthorized" };
    reservation = await ports.reserveCommitted(scope);
  } catch {
    // Includes an ambiguous acknowledgement from the journal; no provider call.
    return { status: "verification-pending" };
  }
  if (reservation.decision === "CONFLICT") return { status: "conflict" };
  if (reservation.decision === "DO_NOT_RESEND") return { status: "verification-pending" };
  if (reservation.decision === "REPLAY") {
    try {
      if (!await ports.isCurrent(actor)) return { status: "unauthorized" };
      return externalIsValid(reservation.externalId) ? { status: "pending", externalId: reservation.externalId }
        : { status: "verification-pending" };
    } catch { return { status: "verification-pending" }; }
  }
  if (reservation.decision !== "SEND_ONCE") return { status: "verification-pending" };
  try {
    if (!await ports.isCurrent(actor)) { await held(); return { status: "unauthorized" }; }
    if (!quoteIsCurrent()) return held();
    const result = await ports.createInvoiceOnce(scope);
    if (!externalIsValid(result.externalId) || result.minor !== minor || result.currency !== currency
      || result.providerAccount !== providerAccount) return held();
    if (!await ports.bind(scope, result.externalId)) return held();
    if (!await ports.isCurrent(actor)) return { status: "unauthorized" };
    return { status: "pending", externalId: result.externalId };
  } catch {
    return held();
  }
}
