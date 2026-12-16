import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeCheckoutHttpRehearsal } from "../../../scripts/remnashop-v1/native-checkout-http-rehearsal";
import type { NativeOrderJournal } from "../../../scripts/remnashop-v1/native-checkout-rehearsal";

const input = { operation_id: "11b40da9-e380-46ec-8d48-71226228f010", plan_id: 8, duration_days: 30, approved_price_minor: 1250 };
const claimId = "75276d03-e380-46ec-8d48-67226228f040";
const request = (body: object = input) => new Request("https://cleanpay.test/rehearsal", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

function fixture() {
  const receipt = { order_id: 87, confirmation_url: "https://unused.test/" };
  const transaction = { id: 87, plan_id: 8, duration_days: 30, currency: "USD", gateway_type: "HELEKET", purchase_type: "NEW", status: "PENDING", target_subscription_id: null, final_price: "12.50" };
  const journal = {
    claim: vi.fn<NativeOrderJournal["claim"]>().mockResolvedValue({ kind: "dispatch_once", claimId }),
    markUnknown: vi.fn<NativeOrderJournal["markUnknown"]>().mockResolvedValue(undefined),
    confirmDirectReceipt: vi.fn<NativeOrderJournal["confirmDirectReceipt"]>().mockResolvedValue(true),
  };
  const send = vi.fn(async (path: string, _token: string, _init: object) => {
    switch (path) {
      case "/api/v1/plans/catalog": return Response.json({ items: [{ id: 8, durations: [{ days: 30, prices: [{ currency: "USD" }] }] }] });
      case "/api/v1/checkout/methods": return Response.json({ items: [{ gateway_type: "HELEKET", currency: "USD", recurring_required: false }] });
      case "/api/v1/checkout/quote": return Response.json({ currency: "USD", final_price: "12.50" });
      case "/api/v1/checkout": return Response.json(receipt, { status: 201 });
      case "/api/v1/transactions/me/87": return Response.json(transaction);
      default: throw new Error("Unexpected path");
    }
  });
  return { journal, send, authorize: vi.fn(async (): Promise<{ userId: number; accessToken: string } | null> => ({ userId: 17, accessToken: "fixture-token" })),
    isCurrent: vi.fn(async () => true), validateSource: vi.fn(() => true),
    findOperation: vi.fn<Parameters<typeof nativeCheckoutHttpRehearsal>[1]["findOperation"]>().mockResolvedValue({ kind: "missing" }),
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("test-only native checkout HTTP composition", () => {
  it("is disabled in production before any dependency access", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const d = fixture();
    expect((await nativeCheckoutHttpRehearsal(request(), d)).status).toBe(404);
    expect(d.validateSource).not.toHaveBeenCalled();
  });

  it("checks source and identity and rejects browser supplied identity", async () => {
    const d = fixture();
    d.validateSource.mockReturnValueOnce(false);
    expect((await nativeCheckoutHttpRehearsal(request(), d)).status).toBe(403);
    expect((await nativeCheckoutHttpRehearsal(request({ ...input, account_id: 99 }), d)).status).toBe(400);
    d.authorize.mockResolvedValueOnce(null);
    expect((await nativeCheckoutHttpRehearsal(request(), d)).status).toBe(401);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.journal.claim).not.toHaveBeenCalled();
  });

  it("uses the authenticated user and trusted gateway quote, then binds the direct own order", async () => {
    const d = fixture();
    const res = await nativeCheckoutHttpRehearsal(request(), d);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ outcome: "order_confirmed", order_id: 87 });
    expect(d.send.mock.calls.map(x => x[0])).toEqual([
      "/api/v1/plans/catalog", "/api/v1/checkout/methods", "/api/v1/checkout/quote",
      "/api/v1/checkout", "/api/v1/transactions/me/87",
    ]);
    expect(d.send.mock.calls.every(x => x[1] === "fixture-token")).toBe(true);
    expect(d.send.mock.calls[3][2]).toMatchObject({ method: "POST", body: JSON.stringify({ plan_id: 8, duration_days: 30, currency: "USD", gateway_type: "HELEKET", purchase_type: "NEW", expected_price: "12.50" }) });
    expect(d.journal.confirmDirectReceipt).toHaveBeenCalledWith(expect.objectContaining({ accountId: 17, amountMinor: 1250 }), claimId, 87);
  });

  it("requires a fresh exact price before claiming or sending any order", async () => {
    const d = fixture();
    const res = await nativeCheckoutHttpRehearsal(request({ ...input, approved_price_minor: 1249 }), d);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ outcome: "price_changed" });
    expect(d.journal.claim).not.toHaveBeenCalled();
    expect(d.send.mock.calls).toHaveLength(3);
  });

  it("replays original owned terms without a new quote or dispatch", async () => {
    const d = fixture();
    d.findOperation.mockResolvedValueOnce({kind: "confirmed", orderId: 87});
    const res = await nativeCheckoutHttpRehearsal(request(), d);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({outcome: "order_confirmed", order_id: 87});
    expect(d.findOperation).toHaveBeenCalledWith(expect.objectContaining({accountId: 17, amountMinor: 1250, planId: 8}));
    expect(d.send).not.toHaveBeenCalled();
    expect(d.journal.claim).not.toHaveBeenCalled();
  });

  it("returns no order for a conflict or unresolved operation and does not re-quote", async () => {
    const d = fixture();
    for (const kind of ["conflict", "do_not_resend"] as const) {
      d.findOperation.mockResolvedValueOnce({kind});
      const res = await nativeCheckoutHttpRehearsal(request(), d);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({outcome: kind});
    }
    expect(d.send).not.toHaveBeenCalled();
    expect(d.journal.claim).not.toHaveBeenCalled();
  });

  it("does not disclose stored data when the session is no longer current", async () => {
    const d = fixture();
    d.findOperation.mockResolvedValueOnce({kind: "confirmed", orderId: 87});
    d.isCurrent.mockResolvedValueOnce(false);
    const res = await nativeCheckoutHttpRehearsal(request(), d);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({outcome: "not_authenticated"});
    expect(d.send).not.toHaveBeenCalled();
  });

  it("does not turn a failed own read into a confirmed result", async () => {
    const d = fixture();
    const native = d.send.getMockImplementation()!;
    d.send.mockImplementation((p, token, init) => p.endsWith("/87") ? Promise.resolve(new Response(null, { status: 404 })) : native(p, token, init));
    const res = await nativeCheckoutHttpRehearsal(request(), d);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ outcome: "do_not_resend" });
    expect(d.journal.markUnknown).toHaveBeenCalledOnce();
    expect(d.journal.confirmDirectReceipt).not.toHaveBeenCalled();
  });

  it("does not send an order if the authenticated session disappears after the claim", async () => {
    const d = fixture();
    d.isCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const res = await nativeCheckoutHttpRehearsal(request(), d);
    expect(res.status).toBe(409);
    expect(d.send.mock.calls).toHaveLength(3);
    expect(d.journal.markUnknown).toHaveBeenCalledOnce();
  });
});


describe("server-selected synthetic RUB YooKassa profile", () => {
  function rubFixture(quoteCurrency = "RUB", orderCurrency = "RUB") {
    const d = fixture();
    d.send.mockImplementation(async (path) => {
      switch (path) {
        case "/api/v1/plans/catalog": return Response.json({ items: [{ id: 8, durations: [{ days: 30, prices: [{ currency: "RUB" }] }] }] });
        case "/api/v1/checkout/methods": return Response.json({ items: [{ gateway_type: "YOOKASSA", currency: "RUB", recurring_required: false }] });
        case "/api/v1/checkout/quote": return Response.json({ currency: quoteCurrency, final_price: "12.50" });
        case "/api/v1/checkout": return Response.json({ order_id: 87 }, { status: 201 });
        case "/api/v1/transactions/me/87": return Response.json({ id: 87, plan_id: 8, duration_days: 30, currency: orderCurrency, gateway_type: "YOOKASSA", purchase_type: "NEW", status: "PENDING", target_subscription_id: null, final_price: "12.50" });
        default: throw new Error("Unexpected path");
      }
    });
    return { ...d, profile: { currency: "RUB", gateway: "YOOKASSA" } as const };
  }

  it("uses the trusted RUB profile for quote, checkout, and receipt binding", async () => {
    const d = rubFixture();
    expect((await nativeCheckoutHttpRehearsal(request({ ...input, currency: "USD" }), d)).status).toBe(400);
    expect(d.send).not.toHaveBeenCalled();
    const res = await nativeCheckoutHttpRehearsal(request(), {
      ...d, profile: { ...d.profile, ...Object.fromEntries([["accountId", 99]]) },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ outcome: "order_confirmed", order_id: 87 });
    const checkout = d.send.mock.calls.filter(([path]) => path === "/api/v1/checkout");
    expect(checkout).toHaveLength(1);
    expect(checkout[0][2]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ plan_id: 8, duration_days: 30, currency: "RUB", gateway_type: "YOOKASSA", purchase_type: "NEW", expected_price: "12.50" }),
    });
    expect(d.journal.confirmDirectReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ currency: "RUB", gateway: "YOOKASSA", accountId: 17 }), claimId, 87,
    );
  });

  it("does not claim or dispatch when the quote currency differs", async () => {
    const d = rubFixture("USD");
    expect((await nativeCheckoutHttpRehearsal(request(), d)).status).toBe(502);
    expect(d.journal.claim).not.toHaveBeenCalled();
    expect(d.send.mock.calls.map(([path]) => path)).not.toContain("/api/v1/checkout");
  });

  it("holds the claim without confirming when the receipt currency differs", async () => {
    const d = rubFixture("RUB", "USD");
    const res = await nativeCheckoutHttpRehearsal(request(), d);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ outcome: "do_not_resend" });
    expect(d.journal.markUnknown).toHaveBeenCalledTimes(1);
    expect(d.journal.confirmDirectReceipt).not.toHaveBeenCalled();
  });
});

describe("checkout rejects invalid input and unavailable evidence without dispatch", () => {
  it.each([
    [new Request("https://cleanpay.test/rehearsal"), 405],
    [new Request("https://cleanpay.test/rehearsal?unexpected=yes", { method: "POST" }), 400],
    [new Request("https://cleanpay.test/rehearsal", { method: "POST", body: "{}" }), 415],
  ])("rejects malformed transport before authorizing", async (incoming, status) => {
    const d = fixture();
    expect((await nativeCheckoutHttpRehearsal(incoming, d)).status).toBe(status);
    expect(d.authorize).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
  });

  it("fails closed if the journal is unavailable or has an invalid receipt", async () => {
    const d = fixture();
    d.findOperation.mockRejectedValueOnce(new Error("journal offline"))
      .mockResolvedValueOnce({ kind: "confirmed", orderId: 0 });
    expect((await nativeCheckoutHttpRehearsal(request(), d)).status).toBe(503);
    expect((await nativeCheckoutHttpRehearsal(request(), d)).status).toBe(409);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.journal.claim).not.toHaveBeenCalled();
  });

  it("does not reserve a plan or payment method that is no longer offered", async () => {
    const d = fixture();
    const res = await nativeCheckoutHttpRehearsal(request({ ...input, plan_id: 999 }), d);
    expect(await res.json()).toEqual({ outcome: "selection_unavailable" });
    const native = d.send.getMockImplementation()!;
    d.send.mockImplementation((p, token, init) => p.endsWith("/methods")
      ? Promise.resolve(Response.json({ items: [] })) : native(p, token, init));
    const noMethod = await nativeCheckoutHttpRehearsal(request(), d);
    expect(noMethod.status).toBe(404);
    expect(await noMethod.json()).toEqual({ outcome: "method_unavailable" });
    expect(d.journal.claim).not.toHaveBeenCalled();
  });

  it("returns a gateway failure if the trusted catalog fails, without reserving", async () => {
    const d = fixture();
    d.send.mockResolvedValueOnce(new Response("fixture unavailable", { status: 503 }));
    const response = await nativeCheckoutHttpRehearsal(request(), d);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ outcome: "native_rehearsal_unavailable" });
    expect(d.journal.claim).not.toHaveBeenCalled();
  });

  it("does not return a confirmed order once the current session is gone", async () => {
    const d = fixture();
    d.isCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await nativeCheckoutHttpRehearsal(request(), d)).status).toBe(401);
    expect(d.journal.confirmDirectReceipt).toHaveBeenCalledOnce();
  });
});
