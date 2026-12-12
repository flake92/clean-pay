import { beforeEach, describe, expect, it, vi } from "vitest";

import { executePaymentWorkflow } from "@/application/payments/execute-payment-workflow";
import type { PaymentWorkflowGateway } from "@/application/payments/ports/payment-workflow";
import { confirmedPaymentOffer, giftPrice } from "@/shared/domain/payment-offer";

const price = {
  gateway_type: "YOOKASSA",
  currency: "RUB",
  currency_symbol: "₽",
  original_amount: "100.00",
  discount_percent: 0,
  final_amount: "100.00",
  is_free: false,
};

const plan = {
  id: 1,
  public_code: "basic",
  name: "Basic",
  description: null,
  traffic_limit: 100,
  device_limit: 3,
  type: "standard",
  recommended_purchase_type: "renew",
  durations: [{ days: 30, prices: [price] }],
};

const request = {
  plan_code: plan.public_code,
  duration_days: 30,
  gateway_type: price.gateway_type,
  ...confirmedPaymentOffer(plan, 30, price),
};

const payment = {
  payment_id: "payment-1",
  payment_url: "https://pay.example/checkout",
  purchase_type: "NEW",
  status: "pending",
  is_free: false,
  final_amount: "100.00",
  currency: "RUB",
};

function gateway(overrides: Partial<PaymentWorkflowGateway> = {}): PaymentWorkflowGateway {
  return {
    loadActor: vi.fn(async () => ({ userId: "user-1", email: "u@example.com", emailVerified: true, telegramId: null })),
    rateLimit: vi.fn(async () => undefined),
    beginOperation: vi.fn()
      .mockResolvedValueOnce({ state: "missing" })
      .mockResolvedValueOnce({ state: "execute", operationId: "operation-1", claimToken: "claim-1", upstreamKey: "upstream-1" }),
    authorize: vi.fn(async () => ({
      context: { secret: "opaque" },
      localUserId: "user-1",
      upstreamAccountId: "upstream-user-1",
    })),
    bindUpstreamOwner: vi.fn(async () => undefined),
    loadOffers: vi.fn(async () => ({
      gateways: [],
      plans: [plan],
      has_current_subscription: false,
      current_subscription_status: null,
    })),
    dispatch: vi.fn(async () => payment),
    markDispatched: vi.fn(async () => undefined),
    completeSuccess: vi.fn(async ({ payment: result }) => result),
    auditSuccess: vi.fn(async () => undefined),
    settleBeforeDispatch: vi.fn(async () => undefined),
    dispatchFailureOutcome: vi.fn((): "UNKNOWN" => "UNKNOWN"),
    settleAfterDispatch: vi.fn(async () => undefined),
    errorFromSnapshot: vi.fn((snapshot) => Object.assign(new Error(snapshot.message), { code: snapshot.code })),
    logAuditFailure: vi.fn(),
    logSettlementFailure: vi.fn(),
    ...overrides,
  };
}

describe("application payment workflow", () => {
  beforeEach(() => vi.clearAllMocks());

  it("owns the complete create-and-dispatch order", async () => {
    const port = gateway();

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .resolves.toEqual({ status: "completed", operationId: "operation-1", payment });

    expect(port.rateLimit).toHaveBeenCalledWith({ kind: "PURCHASE", userId: "user-1" });
    expect(port.beginOperation).toHaveBeenNthCalledWith(2, expect.objectContaining({
      createIfMissing: true,
      expectedUpstreamAccountId: "upstream-user-1",
    }));
    expect(port.bindUpstreamOwner).toHaveBeenCalledBefore(vi.mocked(port.loadOffers));
    expect(port.markDispatched).toHaveBeenCalledBefore(vi.mocked(port.dispatch));
    expect(port.completeSuccess).toHaveBeenCalledBefore(vi.mocked(port.auditSuccess));
  });

  it("authorizes an already claimed operation before provider dispatch", async () => {
    const port = gateway({
      loadActor: vi.fn(async () => ({ userId: "user-1", email: "u@example.com", emailVerified: true, telegramId: "777" })),
      beginOperation: vi.fn(async () => ({
        state: "execute", operationId: "operation-1", claimToken: "claim-1", upstreamKey: "upstream-1",
      } as const)),
    });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .resolves.toMatchObject({ status: "completed" });
    expect(port.rateLimit).toHaveBeenCalledWith({ kind: "PURCHASE", userId: "user-1" });
    expect(port.authorize).toHaveBeenCalledOnce();
  });

  it("selects a renewal offer for extension", async () => {
    const extendRequest = {
      duration_days: request.duration_days,
      gateway_type: request.gateway_type,
      confirmed_amount: request.confirmed_amount,
      confirmed_currency: request.confirmed_currency,
      offer_version: request.offer_version,
    };
    const port = gateway();

    await expect(executePaymentWorkflow(port, { kind: "EXTEND", request: extendRequest }, "key-extend"))
      .resolves.toMatchObject({ status: "completed" });
    expect(port.rateLimit).toHaveBeenCalledWith(expect.objectContaining({ kind: "EXTEND" }));
  });

  it("dispatches a gift confirmed at the list price, not the buyer's discounted price", async () => {
    const discounted = { ...price, discount_percent: 20, final_amount: "80.00" };
    const discountedPlan = { ...plan, durations: [{ days: 30, prices: [discounted] }] };
    const giftRequest = {
      plan_code: plan.public_code,
      duration_days: 30,
      gateway_type: price.gateway_type,
      ...confirmedPaymentOffer(discountedPlan, 30, giftPrice(discounted)),
    };
    const port = gateway({
      loadOffers: vi.fn(async () => ({
        gateways: [],
        plans: [discountedPlan],
        has_current_subscription: true,
        current_subscription_status: "ACTIVE",
      })),
    });

    await expect(executePaymentWorkflow(port, { kind: "GIFT", request: giftRequest }, "key-gift"))
      .resolves.toMatchObject({ status: "completed" });
    expect(giftRequest.confirmed_amount).toBe("100.00");
    expect(port.rateLimit).toHaveBeenCalledWith({ kind: "GIFT", userId: "user-1" });
    expect(port.beginOperation).toHaveBeenCalledWith(expect.objectContaining({
      operation: { kind: "GIFT", payload: giftRequest },
    }));
    expect(port.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      operation: { kind: "GIFT", request: giftRequest },
    }));
  });

  it("refuses a gift confirmed at the discounted own-purchase price", async () => {
    const discounted = { ...price, discount_percent: 20, final_amount: "80.00" };
    const discountedPlan = { ...plan, durations: [{ days: 30, prices: [discounted] }] };
    const port = gateway({
      loadOffers: vi.fn(async () => ({
        gateways: [],
        plans: [discountedPlan],
        has_current_subscription: false,
        current_subscription_status: null,
      })),
    });
    const staleRequest = {
      plan_code: plan.public_code,
      duration_days: 30,
      gateway_type: price.gateway_type,
      ...confirmedPaymentOffer(discountedPlan, 30, discounted),
    };

    await expect(executePaymentWorkflow(port, { kind: "GIFT", request: staleRequest }, "key-gift"))
      .rejects.toMatchObject({ code: "OFFER_CHANGED" });
    expect(port.dispatch).not.toHaveBeenCalled();
  });

  it("never sells a free plan as a gift", async () => {
    const free = { ...price, original_amount: "0.00", final_amount: "0.00", is_free: true };
    const freePlan = { ...plan, durations: [{ days: 30, prices: [free] }] };
    const port = gateway({
      loadOffers: vi.fn(async () => ({
        gateways: [],
        plans: [freePlan],
        has_current_subscription: false,
        current_subscription_status: null,
      })),
    });
    const freeRequest = {
      plan_code: plan.public_code,
      duration_days: 30,
      gateway_type: price.gateway_type,
      ...confirmedPaymentOffer(freePlan, 30, giftPrice(free)),
    };

    await expect(executePaymentWorkflow(port, { kind: "GIFT", request: freeRequest }, "key-gift"))
      .rejects.toMatchObject({ code: "PLAN_UNAVAILABLE" });
    expect(port.dispatch).not.toHaveBeenCalled();
  });

  it("fails closed when operation creation returns no record", async () => {
    const port = gateway({ beginOperation: vi.fn(async () => ({ state: "missing" } as const)) });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .rejects.toMatchObject({ code: "INTERNAL_ERROR", status: 500 });
    expect(port.dispatch).not.toHaveBeenCalled();
  });

  it("fails closed for an adapter state outside the application contract", async () => {
    const port = gateway({ beginOperation: vi.fn(async () => ({ state: "unexpected" }) as never) });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .rejects.toMatchObject({ code: "INTERNAL_ERROR", status: 500 });
  });

  it.each([
    [
      { state: "replay", outcome: "success", operationId: "op-replay", responseStatus: 200, response: payment },
      { status: "completed", operationId: "op-replay", payment },
    ],
    [
      { state: "pending", operationId: "op-pending", reason: "IN_PROGRESS" },
      { status: "pending", operationId: "op-pending", retryAfterSeconds: 5 },
    ],
    [
      { state: "manual_required", operationId: "op-manual" },
      { status: "manual-review", operationId: "op-manual" },
    ],
  ] as const)("returns an existing operation state %# without provider dispatch", async (state, expected) => {
    const port = gateway({ beginOperation: vi.fn(async () => state) });
    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .resolves.toEqual(expected);
    expect(port.authorize).not.toHaveBeenCalled();
    expect(port.dispatch).not.toHaveBeenCalled();
  });

  it("rethrows a persisted failure through the adapter error contract", async () => {
    const error = Object.assign(new Error("persisted"), { code: "OFFER_CHANGED" });
    const port = gateway({
      beginOperation: vi.fn(async () => ({
        state: "replay",
        outcome: "failure",
        operationId: "op-failed",
        responseStatus: 409,
        error: { code: "OFFER_CHANGED", status: 409, message: "changed" },
      } as const)),
      errorFromSnapshot: vi.fn(() => error),
    });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .rejects.toBe(error);
  });

  it("settles a changed offer as final before provider mutation", async () => {
    const port = gateway();
    const changed = { ...request, confirmed_amount: "99.00" };

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request: changed }, "key-1"))
      .rejects.toMatchObject({ code: "OFFER_CHANGED", status: 409 });
    expect(port.settleBeforeDispatch).toHaveBeenCalledWith(expect.objectContaining({ final: true }));
    expect(port.markDispatched).not.toHaveBeenCalled();
    expect(port.dispatch).not.toHaveBeenCalled();
  });

  it("rejects a session identity change before binding or dispatch", async () => {
    const port = gateway({
      authorize: vi.fn(async () => ({ context: {}, localUserId: "user-2", upstreamAccountId: "upstream-2" })),
    });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(port.bindUpstreamOwner).not.toHaveBeenCalled();
    expect(port.dispatch).not.toHaveBeenCalled();
  });

  it("keeps an unknown post-dispatch result pending", async () => {
    const upstreamError = Object.assign(new Error("timeout"), { code: "UPSTREAM_UNAVAILABLE" });
    const port = gateway({ dispatch: vi.fn(async () => { throw upstreamError; }) });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .resolves.toEqual({ status: "pending", operationId: "operation-1", retryAfterSeconds: 5 });
    expect(port.settleAfterDispatch).toHaveBeenCalledWith(expect.objectContaining({
      error: upstreamError,
      outcome: "UNKNOWN",
    }));
  });

  it("does not charge again when a provider accepted before a lost response and the caller retries", async () => {
    const key = "test-lost-response";
    const dispatchKey = "test-upstream-key";
    const operationId = "test-operation";
    const accepted = { ...payment, payment_id: "test-provider-receipt" };
    const acceptedAtProvider = new Map<string, typeof accepted>();
    const providerAccept = vi.fn((upstreamKey: string) => {
      acceptedAtProvider.set(upstreamKey, accepted);
    });
    const readProviderReceipt = vi.fn((upstreamKey: string) => acceptedAtProvider.get(upstreamKey));
    const timeout = Object.assign(new Error("lost provider response"), { code: "UPSTREAM_UNAVAILABLE" });
    const port = gateway({
      beginOperation: vi.fn()
        .mockResolvedValueOnce({ state: "missing" })
        .mockResolvedValueOnce({ state: "execute", operationId, claimToken: "test-claim", upstreamKey: dispatchKey })
        .mockResolvedValueOnce({ state: "pending", operationId, reason: "IN_PROGRESS" }),
      dispatch: vi.fn(async ({ upstreamKey }) => {
        providerAccept(upstreamKey);
        throw timeout;
      }),
    });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, key))
      .resolves.toEqual({ status: "pending", operationId, retryAfterSeconds: 5 });
    expect(port.settleAfterDispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      operationId, outcome: "UNKNOWN", error: timeout,
    }));

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, key))
      .resolves.toEqual({ status: "pending", operationId, retryAfterSeconds: 5 });
    expect(port.beginOperation).toHaveBeenNthCalledWith(3, expect.objectContaining({
      idempotencyKey: key, createIfMissing: false,
    }));
    expect(port.markDispatched).toHaveBeenCalledOnce();
    expect(port.completeSuccess).not.toHaveBeenCalled();

    // The test simulates the reconciliation adapter recording a read-only
    // provider receipt; it does not pretend to exercise that adapter or v1.
    const receipt = readProviderReceipt(dispatchKey);
    expect(receipt).toBe(accepted);
    vi.mocked(port.beginOperation).mockResolvedValueOnce({
      state: "replay", outcome: "success", operationId, responseStatus: 200, response: accepted,
    });
    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, key))
      .resolves.toEqual({ status: "completed", operationId, payment: accepted });

    expect(readProviderReceipt).toHaveBeenCalledExactlyOnceWith(dispatchKey);
    expect(providerAccept).toHaveBeenCalledExactlyOnceWith(dispatchKey);
    expect(port.dispatch).toHaveBeenCalledOnce();
  });


  it("rethrows a classified post-dispatch failure after settlement", async () => {
    const upstreamError = Object.assign(new Error("rejected"), { code: "PAYMENT_FAILED" });
    const port = gateway({
      dispatch: vi.fn(async () => { throw upstreamError; }),
      dispatchFailureOutcome: vi.fn((): "FINAL" => "FINAL"),
    });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .rejects.toBe(upstreamError);
    expect(port.settleAfterDispatch).toHaveBeenCalledWith(expect.objectContaining({ outcome: "FINAL" }));
  });

  it("does not downgrade a completed payment when best-effort audit fails", async () => {
    const auditError = new Error("audit storage unavailable");
    const port = gateway({ auditSuccess: vi.fn(async () => { throw auditError; }) });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .resolves.toEqual({ status: "completed", operationId: "operation-1", payment });
    expect(port.logAuditFailure).toHaveBeenCalledWith(auditError, {
      operationId: "operation-1",
      kind: "PURCHASE",
    });
    expect(port.settleAfterDispatch).not.toHaveBeenCalled();
  });

  it("returns pending and logs when post-dispatch settlement itself fails", async () => {
    const upstreamError = new Error("timeout");
    const settlementError = new Error("database unavailable");
    const port = gateway({
      dispatch: vi.fn(async () => { throw upstreamError; }),
      settleAfterDispatch: vi.fn(async () => { throw settlementError; }),
    });

    await expect(executePaymentWorkflow(port, { kind: "PURCHASE", request }, "key-1"))
      .resolves.toMatchObject({ status: "pending" });
    expect(port.logSettlementFailure).toHaveBeenCalledWith(settlementError, {
      operationId: "operation-1",
      kind: "PURCHASE",
    });
  });
});
