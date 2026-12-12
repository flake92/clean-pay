import { describe, expect, it, vi } from "vitest";

import {
  dispatchNativeOrder, type NativeOrderGateway, type NativeOrderIntent, type NativeOrderJournal,
} from "../../../scripts/remnashop-v1/native-checkout-rehearsal";

const input: NativeOrderIntent = {
  accountId: 17, operationId: "11b40da9-e380-46ec-8d48-71226228f010",
  planId: 8, durationDays: 30, amountMinor: 1250, currency: "USD", gateway: "HELEKET",
};
const claimId = "1cc95d03-e380-46ec-8d48-71226228f030";
const receipt = {
  id: 7, plan_id: 8, duration_days: 30, currency: "USD", gateway_type: "HELEKET",
  purchase_type: "NEW", target_subscription_id: null, status: "PENDING", final_price: "12.5000",
};
function fixture() {
  const journal = {
    claim: vi.fn<NativeOrderJournal["claim"]>().mockResolvedValue({ kind: "dispatch_once", claimId }),
    markUnknown: vi.fn<NativeOrderJournal["markUnknown"]>().mockResolvedValue(undefined),
    confirmDirectReceipt: vi.fn<NativeOrderJournal["confirmDirectReceipt"]>().mockResolvedValue(true),
  };
  const gateway = {
    createOnce: vi.fn<NativeOrderGateway["createOnce"]>().mockResolvedValue({ order_id: 7, confirmation_url: "opaque" }),
    readOwnOrder: vi.fn<NativeOrderGateway["readOwnOrder"]>().mockResolvedValue(receipt),
  };
  return { journal, gateway };
}
describe("isolated native checkout core", () => {
  it("binds the direct response only after a same-account exact own-order read", async () => {
    const { journal, gateway } = fixture();
    expect(await dispatchNativeOrder(input, journal, gateway)).toEqual({
      kind: "order_confirmed", orderId: 7, replayed: false,
    });
    expect(gateway.createOnce).toHaveBeenCalledExactlyOnceWith(input);
    expect(gateway.readOwnOrder).toHaveBeenCalledExactlyOnceWith(17, 7);
    expect(journal.confirmDirectReceipt).toHaveBeenCalledExactlyOnceWith(input, claimId, 7);
    expect(journal.markUnknown).not.toHaveBeenCalled();
  });

  it("blocks resend after a simulated lost response and never guesses from history", async () => {
    const { journal, gateway } = fixture();
    journal.claim.mockResolvedValueOnce({ kind: "dispatch_once", claimId }).mockResolvedValue({ kind: "do_not_resend" });
    let acceptedOrders = 0;
    gateway.createOnce.mockImplementationOnce(async () => {
      ++acceptedOrders;
      throw new Error("fixture accepted the order but transport dropped the direct response");
    });
    expect(await dispatchNativeOrder(input, journal, gateway)).toEqual({ kind: "do_not_resend" });
    expect(await dispatchNativeOrder(input, journal, gateway)).toEqual({ kind: "do_not_resend" });
    expect(acceptedOrders).toBe(1);
    expect(gateway.createOnce).toHaveBeenCalledTimes(1);
    expect(gateway.readOwnOrder).not.toHaveBeenCalled();
    expect(journal.markUnknown).toHaveBeenCalledExactlyOnceWith(input, claimId);
  });

  it.each([
    { final_price: "12.5001" }, { final_price: 12.5 }, { currency: "RUB" }, { plan_id: 1 },
    { target_subscription_id: 11 }, { purchase_type: "RENEW" }, { status: "PAID" },
    { gateway_type: "OTHER" }, { id: 8 }, { duration_days: 31 },
  ])("holds unmatched native evidence instead of confirming %o", async override => {
    const { journal, gateway } = fixture();
    gateway.readOwnOrder.mockResolvedValue({ ...receipt, ...override });
    expect(await dispatchNativeOrder(input, journal, gateway)).toEqual({ kind: "do_not_resend" });
    expect(journal.confirmDirectReceipt).not.toHaveBeenCalled();
    expect(journal.markUnknown).toHaveBeenCalledTimes(1);
  });

  it("does not call upstream when intent is invalid, claim failed, or a confirmed order already exists", async () => {
    const { journal, gateway } = fixture();
    expect(await dispatchNativeOrder({ ...input, accountId: 0 }, journal, gateway)).toEqual({ kind: "invalid_intent" });
    expect(journal.claim).not.toHaveBeenCalled();
    journal.claim.mockRejectedValueOnce(new Error("not committed"));
    expect(await dispatchNativeOrder(input, journal, gateway)).toEqual({ kind: "unavailable" });
    journal.claim.mockResolvedValueOnce({ kind: "already_confirmed", orderId: 7 });
    expect(await dispatchNativeOrder(input, journal, gateway)).toEqual({
      kind: "order_confirmed", orderId: 7, replayed: true,
    });
    expect(gateway.createOnce).not.toHaveBeenCalled();
  });

  it("does not leak a success if receipt persistence and failure journaling both fail", async () => {
    const { journal, gateway } = fixture();
    journal.confirmDirectReceipt.mockRejectedValueOnce(new Error("storage unavailable"));
    journal.markUnknown.mockRejectedValueOnce(new Error("storage unavailable"));
    expect(await dispatchNativeOrder(input, journal, gateway)).toEqual({ kind: "do_not_resend" });
    expect(gateway.createOnce).toHaveBeenCalledTimes(1);
  });
});
