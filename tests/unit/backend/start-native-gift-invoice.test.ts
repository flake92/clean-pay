import { describe, expect, it, vi } from "vitest";
import { startNativeGiftInvoice, type NativeGiftInvoicePorts } from "../../../scripts/remnashop-v1/staging-start-native-gift-invoice";

const actor = { origin: "https://gift.fixture.invalid", ownerId: 3 };
const operation = "00000000-0000-4000-8000-000000000001";
const scope = { ...actor, operationId: operation, quoteHash: "a".repeat(64), minor: 1500n,
  currency: "USD", providerAccount: "fixture-account" };
const invoice = { externalId: "fixture-0001", minor: scope.minor, currency: scope.currency,
  providerAccount: scope.providerAccount };

function harness() {
  const calls: string[] = [];
  const ports = {
    loadTrustedQuote: vi.fn<NativeGiftInvoicePorts["loadTrustedQuote"]>().mockResolvedValue({ ...scope, validUntil: 200 }),
    isCurrent: vi.fn<NativeGiftInvoicePorts["isCurrent"]>().mockResolvedValue(true),
    now: vi.fn().mockReturnValue(100),
    reserveCommitted: vi.fn<NativeGiftInvoicePorts["reserveCommitted"]>().mockImplementation(async () => {
      calls.push("reserve"); return { decision: "SEND_ONCE" };
    }),
    createInvoiceOnce: vi.fn<NativeGiftInvoicePorts["createInvoiceOnce"]>().mockImplementation(async () => {
      calls.push("provider"); return invoice;
    }),
    bind: vi.fn<NativeGiftInvoicePorts["bind"]>().mockImplementation(async () => { calls.push("bind"); return true; }),
    hold: vi.fn<NativeGiftInvoicePorts["hold"]>().mockResolvedValue(true),
  };
  return { calls, ports, execute: () => startNativeGiftInvoice(actor, operation, ports) };
}

describe("staged gift invoice application service", () => {
  it("commits intent before one provider call and binds only the matching result", async () => {
    const h = harness();
    expect(await h.execute()).toEqual({ status: "pending", externalId: invoice.externalId });
    expect(h.calls).toEqual(["reserve","provider","bind"]);
    expect(h.ports.createInvoiceOnce).toHaveBeenCalledWith(scope);
    expect(h.ports.bind).toHaveBeenCalledWith(scope, invoice.externalId);
  });
  it("does not reserve for an expired, non-integral, or differently owned server quote", async () => {
    for (const update of [{ validUntil: 100 }, { validUntil: NaN }, { ownerId: 4 }, { origin: "https://other.invalid" },
      { operationId: "00000000-0000-4000-8000-000000000002" }, { minor: 0n }]) {
      const h = harness();
      h.ports.loadTrustedQuote.mockResolvedValue({ ...scope, validUntil: 200, ...update });
      expect(await h.execute()).toEqual({ status: "unavailable" });
      expect(h.ports.reserveCommitted).not.toHaveBeenCalled();
    }
  });
  it("never dispatches if the clock becomes invalid after reservation", async () => {
    const h = harness();
    h.ports.now.mockReturnValueOnce(100).mockReturnValueOnce(NaN);
    expect(await h.execute()).toEqual({ status: "verification-pending" });
    expect(h.ports.createInvoiceOnce).not.toHaveBeenCalled();
    expect(h.ports.hold).toHaveBeenCalledWith(scope);
  });
  it("does not resend on replay, mismatched quote, or uncertain intent", async () => {
    const h = harness();
    h.ports.reserveCommitted.mockResolvedValueOnce({ decision: "REPLAY", externalId: invoice.externalId })
      .mockResolvedValueOnce({ decision: "CONFLICT" }).mockResolvedValueOnce({ decision: "DO_NOT_RESEND" })
      .mockRejectedValueOnce(Error("grant acknowledgement lost"));
    expect(await h.execute()).toEqual({ status: "pending", externalId: invoice.externalId });
    expect(await h.execute()).toEqual({ status: "conflict" });
    expect(await h.execute()).toEqual({ status: "verification-pending" });
    expect(await h.execute()).toEqual({ status: "verification-pending" });
    expect(h.ports.createInvoiceOnce).not.toHaveBeenCalled();
  });
  it("rechecks the actor after durable reservation and never sends after revocation", async () => {
    const h = harness();
    h.ports.isCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await h.execute()).toEqual({ status: "unauthorized" });
    expect(h.ports.hold).toHaveBeenCalledWith(scope);
    expect(h.ports.createInvoiceOnce).not.toHaveBeenCalled();
  });
  it("holds an uncertain dispatch or mismatched provider result without binding", async () => {
    for (const result of [null, { ...invoice, minor: 1499n }, { ...invoice, currency: "RUB" },
      { ...invoice, providerAccount: "fixture-other" }]) {
      const h = harness();
      if (result === null) h.ports.createInvoiceOnce.mockRejectedValue(Error("uncertain"));
      else h.ports.createInvoiceOnce.mockResolvedValue(result);
      expect(await h.execute()).toEqual({ status: "verification-pending" });
      expect(h.ports.createInvoiceOnce).toHaveBeenCalledTimes(1);
      expect(h.ports.bind).not.toHaveBeenCalled();
      expect(h.ports.hold).toHaveBeenCalledWith(scope);
    }
  });
  it("does not return an invoice if binding is uncertain or the actor has since logged out", async () => {
    const failure = harness();
    failure.ports.bind.mockResolvedValue(false);
    failure.ports.hold.mockRejectedValue(Error("journal unavailable"));
    expect(await failure.execute()).toEqual({ status: "verification-pending" });
    const revoked = harness();
    revoked.ports.isCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await revoked.execute()).toEqual({ status: "unauthorized" });
    expect(revoked.ports.bind).toHaveBeenCalledWith(scope, invoice.externalId);
  });
});
