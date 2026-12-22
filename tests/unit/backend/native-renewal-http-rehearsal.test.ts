import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeRenewalHttpRehearsal } from "../../../scripts/remnashop-v1/native-renewal-http-rehearsal";
import type { NativeRenewalJournal } from "../../../scripts/remnashop-v1/native-renewal-rehearsal";

const input = { operation_id: "11b40da9-e380-46ec-8d48-71226228f010", subscription_id: 4, plan_id: 8, duration_days: 30, approved_price_minor: 1250 };
const claimId = "75276d03-e380-46ec-8d48-67226228f040";
const request = (body: object = input) => new Request("https://cleanpay.test/rehearsal", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

function fixture() {
  const receipt = { order_id: 87, confirmation_url: "https://unused.test/" };
  const transaction = { id: 87, plan_id: 8, duration_days: 30, currency: "USD", gateway_type: "HELEKET", purchase_type: "RENEW", status: "PENDING", target_subscription_id: 4, final_price: "12.50" };
  const journal = {
    claim: vi.fn<NativeRenewalJournal["claim"]>().mockResolvedValue({ kind: "dispatch_once", claimId }),
    markUnknown: vi.fn<NativeRenewalJournal["markUnknown"]>().mockResolvedValue(undefined),
    confirmDirectReceipt: vi.fn<NativeRenewalJournal["confirmDirectReceipt"]>().mockResolvedValue(true),
  };
  const send = vi.fn(async (path: string, _token: string, _init: object) => {
    switch (path) {
      case "/api/v1/subscriptions/me": return Response.json({ items: [{ id: 4, status: "ACTIVE" }] });
      case "/api/v1/plans/catalog?renew_subscription_id=4": return Response.json({ items: [{ id: 8, durations: [{ days: 30, prices: [{ currency: "USD" }] }] }] });
      case "/api/v1/checkout/methods": return Response.json({ items: [{ gateway_type: "HELEKET", currency: "USD", recurring_required: false }] });
      case "/api/v1/checkout/quote": return Response.json({ currency: "USD", final_price: "12.50" });
      case "/api/v1/checkout": return Response.json(receipt, { status: 201 });
      case "/api/v1/transactions/me/87": return Response.json(transaction);
      default: throw new Error("Unexpected path");
    }
  });
  return { journal, send, authorize: vi.fn(async (): Promise<{ userId: number; accessToken: string } | null> => ({ userId: 17, accessToken: "fixture-token" })),
    isCurrent: vi.fn(async () => true), validateSource: vi.fn(() => true),
    findOperation: vi.fn<Parameters<typeof nativeRenewalHttpRehearsal>[1]["findOperation"]>().mockResolvedValue({ kind: "missing" }),
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("test-only native checkout HTTP composition", () => {
  it("is disabled in production before any dependency access", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const d = fixture();
    expect((await nativeRenewalHttpRehearsal(request(), d)).status).toBe(404);
    expect(d.validateSource).not.toHaveBeenCalled();
  });

  it("checks source and identity and rejects browser supplied identity", async () => {
    const d = fixture();
    d.validateSource.mockReturnValueOnce(false);
    expect((await nativeRenewalHttpRehearsal(request(), d)).status).toBe(403);
    expect((await nativeRenewalHttpRehearsal(request({ ...input, account_id: 99 }), d)).status).toBe(400);
    d.authorize.mockResolvedValueOnce(null);
    expect((await nativeRenewalHttpRehearsal(request(), d)).status).toBe(401);
    expect(d.send).not.toHaveBeenCalled();
    expect(d.journal.claim).not.toHaveBeenCalled();
  });

  it("rejects a foreign target before catalogue, provider quote or claim", async () => {
    const d = fixture();
    const res = await nativeRenewalHttpRehearsal(request({ ...input, subscription_id: 5 }), d);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ outcome: "target_unavailable" });
    expect(d.send.mock.calls.map(x => x[0])).toEqual(["/api/v1/subscriptions/me"]);
    expect(d.journal.claim).not.toHaveBeenCalled();
    expect(d.findOperation).not.toHaveBeenCalled();
  });

  it("does not bind a direct receipt for a different renewal target", async () => {
    const d = fixture();
    const native = d.send.getMockImplementation()!;
    d.send.mockImplementation(async (p, token, init) => {
      const result = await native(p, token, init);
      return p.endsWith("/87") ? Response.json({...(await result.json()),target_subscription_id:15}) : result;
    });
    const res = await nativeRenewalHttpRehearsal(request(), d);
    expect(await res.json()).toEqual({ outcome: "do_not_resend" });
    expect(d.journal.markUnknown).toHaveBeenCalledOnce();
    expect(d.journal.confirmDirectReceipt).not.toHaveBeenCalled();
  });

  it("uses the authenticated user and trusted gateway quote, then binds the direct own order", async () => {
    const d = fixture();
    const res = await nativeRenewalHttpRehearsal(request(), d);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ outcome: "order_confirmed", order_id: 87 });
    expect(d.send.mock.calls.map(x => x[0])).toEqual([
      "/api/v1/subscriptions/me", "/api/v1/plans/catalog?renew_subscription_id=4", "/api/v1/checkout/methods", "/api/v1/checkout/quote",
      "/api/v1/checkout", "/api/v1/transactions/me/87",
    ]);
    expect(d.send.mock.calls.every(x => x[1] === "fixture-token")).toBe(true);
    expect(d.send.mock.calls[4][2]).toMatchObject({ method: "POST", body: JSON.stringify({ plan_id: 8, duration_days: 30, currency: "USD", gateway_type: "HELEKET", purchase_type: "RENEW", target_subscription_id: 4, expected_price: "12.50" }) });
    expect(d.journal.confirmDirectReceipt).toHaveBeenCalledWith(expect.objectContaining({ accountId: 17, amountMinor: 1250 }), claimId, 87);
  });

  it("requires a fresh exact price before claiming or sending any order", async () => {
    const d = fixture();
    const res = await nativeRenewalHttpRehearsal(request({ ...input, approved_price_minor: 1249 }), d);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ outcome: "price_changed" });
    expect(d.journal.claim).not.toHaveBeenCalled();
    expect(d.send.mock.calls).toHaveLength(4);
  });

  it("replays original owned terms without a new quote or dispatch", async () => {
    const d = fixture();
    d.findOperation.mockResolvedValueOnce({kind: "confirmed", orderId: 87});
    const res = await nativeRenewalHttpRehearsal(request(), d);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({outcome: "order_confirmed", order_id: 87});
    expect(d.findOperation).toHaveBeenCalledWith(expect.objectContaining({accountId: 17, amountMinor: 1250, planId: 8}));
    expect(d.send.mock.calls.map(x => x[0])).toEqual(["/api/v1/subscriptions/me"]);
    expect(d.journal.claim).not.toHaveBeenCalled();
  });

  it("returns no order for a conflict or unresolved operation and does not re-quote", async () => {
    const d = fixture();
    for (const kind of ["conflict", "do_not_resend"] as const) {
      d.findOperation.mockResolvedValueOnce({kind});
      const res = await nativeRenewalHttpRehearsal(request(), d);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({outcome: kind});
    }
    expect(d.send.mock.calls.map(x => x[0])).toEqual(["/api/v1/subscriptions/me", "/api/v1/subscriptions/me"]);
    expect(d.journal.claim).not.toHaveBeenCalled();
  });

  it("does not disclose stored data when the session is no longer current", async () => {
    const d = fixture();
    d.findOperation.mockResolvedValueOnce({kind: "confirmed", orderId: 87});
    d.isCurrent.mockResolvedValueOnce(false);
    const res = await nativeRenewalHttpRehearsal(request(), d);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({outcome: "not_authenticated"});
    expect(d.send).not.toHaveBeenCalled();
  });

  it("does not turn a failed own read into a confirmed result", async () => {
    const d = fixture();
    const native = d.send.getMockImplementation()!;
    d.send.mockImplementation((p, token, init) => p.endsWith("/87") ? Promise.resolve(new Response(null, { status: 404 })) : native(p, token, init));
    const res = await nativeRenewalHttpRehearsal(request(), d);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ outcome: "do_not_resend" });
    expect(d.journal.markUnknown).toHaveBeenCalledOnce();
    expect(d.journal.confirmDirectReceipt).not.toHaveBeenCalled();
  });

  it("does not send an order if the authenticated session disappears after the claim", async () => {
    const d = fixture();
    d.isCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const res = await nativeRenewalHttpRehearsal(request(), d);
    expect(res.status).toBe(409);
    expect(d.send.mock.calls).toHaveLength(4);
    expect(d.journal.markUnknown).toHaveBeenCalledOnce();
  });
});

describe("server-selected synthetic RUB YooKassa renewal", () => {
  function rubFixture(target = 4, quoteCurrency = "RUB") {
    const d = fixture();
    const stock = d.send.getMockImplementation()!;
    d.send.mockImplementation(async (path, token, init) => {
      switch (path) {
        case "/api/v1/plans/catalog?renew_subscription_id=4":
          return Response.json({ items: [{ id: 8, durations: [{ days: 30, prices: [{ currency: "RUB" }] }] }] });
        case "/api/v1/checkout/methods":
          return Response.json({ items: [{ gateway_type: "YOOKASSA", currency: "RUB", recurring_required: false }] });
        case "/api/v1/checkout/quote":
          return Response.json({ currency: quoteCurrency, final_price: "12.50" });
        case "/api/v1/transactions/me/87":
          return Response.json({ id: 87, plan_id: 8, duration_days: 30, currency: "RUB",
            gateway_type: "YOOKASSA", purchase_type: "RENEW", status: "PENDING", target_subscription_id: target, final_price: "12.50" });
        default: return stock(path, token, init);
      }
    });
    return { ...d, profile: { currency: "RUB", gateway: "YOOKASSA" } as const };
  }

  it("binds a direct RUB receipt to the authenticated existing subscription", async () => {
    const d = rubFixture();
    const r = await nativeRenewalHttpRehearsal(request(), d);
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ outcome: "order_confirmed", order_id: 87 });
    expect(d.send.mock.calls[4][2]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ plan_id: 8, duration_days: 30, currency: "RUB", gateway_type: "YOOKASSA",
        purchase_type: "RENEW", target_subscription_id: 4, expected_price: "12.50" }),
    });
    expect(d.journal.confirmDirectReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 17, subscriptionId: 4, currency: "RUB", amountMinor: 1250 }),
      claimId, 87,
    );
  });

  it("never claims on a wrong currency quote and marks the wrong renewal target uncertain", async () => {
    const wrongQuote = rubFixture(4, "USD");
    expect((await nativeRenewalHttpRehearsal(request(), wrongQuote)).status).toBe(502);
    expect(wrongQuote.journal.claim).not.toHaveBeenCalled();
    const wrongTarget = rubFixture(99);
    const r = await nativeRenewalHttpRehearsal(request(), wrongTarget);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ outcome: "do_not_resend" });
    expect(wrongTarget.journal.markUnknown).toHaveBeenCalledOnce();
    expect(wrongTarget.journal.confirmDirectReceipt).not.toHaveBeenCalled();
  });
});
