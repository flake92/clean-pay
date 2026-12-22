import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeChangeHttpRehearsal } from "../../../scripts/remnashop-v1/native-change-http-rehearsal";

const original = { operation_id: "00000000-0000-4000-8000-000000000001",
  subscription_id: 2, plan_id: 9301, duration_days: 30, approved_price_minor: 100 };
const claimId = "00000000-0000-4000-8000-000000000002";
const good = { id: 2, status: "ACTIVE", plan_id: 1, is_trial: false };
const paths = { owner: "/api/v1/subscriptions/me", catalog: "/api/v1/plans/catalog",
  methods: "/api/v1/checkout/methods", quote: "/api/v1/checkout/quote", checkout: "/api/v1/checkout",
  order: "/api/v1/transactions/me/81" };
function request(input = original) {
  return new Request("https://change.fixture.invalid/dispatch", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  });
}

function fixture(opts: { ownership?: object; price?: string; lose?: boolean; wrongReceipt?: boolean; logoutOnClaim?: boolean } = {}) {
  vi.stubEnv("NODE_ENV", "test");
  const calls: {path:string; method:string; body?:string}[] = [];
  let state: "missing" | "claimed" | "confirmed" | "unknown" = "missing";
  let active = true;
  let stored: object | undefined;
  const journal = {
    claim: vi.fn(async (value: object) => {
      if (state !== "missing") return { kind: "do_not_resend" } as const;
      state = "claimed"; stored = value;
      if (opts.logoutOnClaim) active = false;
      return { kind: "dispatch_once", claimId } as const;
    }),
    markUnknown: vi.fn(async () => { state = "unknown"; }),
    confirmDirectReceipt: vi.fn(async () => { state = "confirmed"; return true; }),
  };
  const send = async (path:string, token:string, req:{method:"GET"|"POST";signal:AbortSignal;body?:string}) => {
    expect(token).toBe("fixture-only");
    calls.push({path,method:req.method,body:req.body});
    if (path === paths.owner) return Response.json(opts.ownership ?? {items:[good],total:1});
    if (path === paths.catalog) return Response.json({items:[{id:9301,durations:[{days:30,prices:[{currency:"USD"}]}]}]});
    if (path === paths.methods) return Response.json({items:[{gateway_type:"HELEKET",currency:"USD",recurring_required:false}]});
    if (path === paths.quote) return Response.json({currency:"USD",final_price:opts.price ?? "1.00"});
    if (path === paths.checkout) {
      if (opts.lose) throw new Error("transport receipt lost in fixture");
      return Response.json({order_id:81,confirmation_url:"https://discard.fixture.invalid/no-access"},{status:201});
    }
    if (path === paths.order) return Response.json({id:81,plan_id:9301,duration_days:30,currency:"USD",gateway_type:"HELEKET",
      purchase_type:"CHANGE",target_subscription_id:opts.wrongReceipt ? 3 : 2,status:"PENDING",final_price:"1.00"});
    throw new Error("unexpected path: " + path);
  };
  const deps = {
    authorize: async () => ({userId:1,accessToken:"fixture-only"}), isCurrent: async () => active, validateSource: () => true,
    journal, send,
    findOperation: async (value: object) => state === "missing" ? {kind:"missing"} as const
      : state === "confirmed" && JSON.stringify(value) === JSON.stringify(stored) ? {kind:"confirmed",orderId:81} as const
      : {kind:"do_not_resend"} as const,
  };
  return {calls,journal,deps,run:(input=original) => nativeChangeHttpRehearsal(request(input),deps)};
}

afterEach(() => vi.unstubAllEnvs());

describe("fixed-term CHANGE checkout fixture only", () => {
  it("binds exact quote and owned order, then replays without another quote or dispatch", async () => {
    const f=fixture();
    const result=await f.run();
    expect(result.status).toBe(201);
    expect(await result.json()).toEqual({outcome:"order_confirmed",order_id:81});
    expect(f.calls.map(x=>x.path)).toEqual(Object.values(paths));
    expect(JSON.parse(f.calls[3].body!)).toEqual({plan_id:9301,duration_days:30,currency:"USD",gateway_type:"HELEKET",change_subscription_id:2});
    expect(JSON.parse(f.calls[4].body!)).toEqual({plan_id:9301,duration_days:30,currency:"USD",gateway_type:"HELEKET",purchase_type:"CHANGE",target_subscription_id:2,expected_price:"1.00"});
    expect((await f.run()).status).toBe(200);
    expect(f.calls.filter(x=>x.path===paths.checkout)).toHaveLength(1);
    expect(f.calls.filter(x=>x.path===paths.quote)).toHaveLength(1);
  });

  it.each([{items:[],total:0},{items:[good],total:2},{items:[good,good],total:2},
    {items:[{...good,plan_id:9301}],total:1},{items:[{...good,is_trial:true}],total:1}])("refuses foreign, partial, duplicated, same-plan or trial ownership %#", async (ownership) => {
    const f=fixture({ownership});
    expect([404,502]).toContain((await f.run()).status);
    expect(f.calls.map(x=>x.path)).toEqual([paths.owner]);
    expect(f.journal.claim).not.toHaveBeenCalled();
  });

  it.each(["2.00","1.0001"])("refuses stale or fractional-cent approvals: %s", async (price) => {
    const f=fixture({price});
    expect([409,502]).toContain((await f.run()).status);
    expect(f.journal.claim).not.toHaveBeenCalled();
    expect(f.calls.find(x=>x.path===paths.checkout)).toBeUndefined();
  });

  it.each([{lose:true},{wrongReceipt:true},{logoutOnClaim:true}])("does not resend after ambiguity %#", async (failure) => {
    const f=fixture(failure);
    expect((await f.run()).status).toBe(409);
    expect(f.journal.markUnknown).toHaveBeenCalledTimes(1);
    expect(f.journal.confirmDirectReceipt).not.toHaveBeenCalled();
    await f.run();
    expect(f.calls.filter(x=>x.path===paths.checkout)).toHaveLength(failure.logoutOnClaim ? 0 : 1);
  });

  it("permits at most one dispatch under concurrent intents", async () => {
    const f=fixture();
    const results=await Promise.all([f.run(),f.run()]);
    expect(results.some(r=>r.status===201)).toBe(true);
    expect(f.calls.filter(x=>x.path===paths.checkout)).toHaveLength(1);
  });

  it("fails closed outside test", async () => {
    const f=fixture();
    vi.stubEnv("NODE_ENV","production");
    expect((await f.run()).status).toBe(404);
    expect(f.calls).toEqual([]);
  });
});


describe("server-selected synthetic RUB YooKassa plan change", () => {
  function rubSetup(quoteCurrency = "RUB", target = 2) {
    const d = fixture();
    const stock = d.deps.send;
    return { ...d, deps: {
      ...d.deps, profile: {currency:"RUB",gateway:"YOOKASSA"} as const,
      async send(path: string, token: string, init: Parameters<typeof stock>[2]) {
        const response = await stock(path, token, init);
        if (path === paths.catalog) return Response.json({items:[{id:9301,durations:[{days:30,prices:[{currency:"RUB"}]}]}]});
        if (path === paths.methods) return Response.json({items:[{gateway_type:"YOOKASSA",currency:"RUB",recurring_required:false}]});
        if (path === paths.quote) return Response.json({currency:quoteCurrency,final_price:"1.00"});
        if (path === paths.order) return Response.json({ ...await response.json(), currency:"RUB",gateway_type:"YOOKASSA",target_subscription_id:target});
        return response;
      },
    }};
  }

  it("binds a RUB order to the exact owned plan-change target", async () => {
    const d = rubSetup();
    const r = await nativeChangeHttpRehearsal(request(), d.deps);
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({outcome:"order_confirmed",order_id:81});
    expect(JSON.parse(d.calls.find(call => call.path === paths.checkout)?.body ?? "{}")).toMatchObject({
      currency:"RUB", gateway_type:"YOOKASSA", target_subscription_id:2, purchase_type:"CHANGE", expected_price:"1.00",
    });
    const retry = await nativeChangeHttpRehearsal(request(), d.deps);
    expect(retry.status).toBe(200);
    expect(d.calls.filter(call => call.path === paths.checkout)).toHaveLength(1);
  });

  it("does not reserve after a currency mismatch and does not confirm the wrong target", async () => {
    const wrongQuote = rubSetup("USD");
    expect((await nativeChangeHttpRehearsal(request(), wrongQuote.deps)).status).toBe(502);
    expect(wrongQuote.calls.filter(call => call.path === paths.checkout)).toHaveLength(0);
    const wrongTarget = rubSetup("RUB", 7);
    const rejected = await nativeChangeHttpRehearsal(request(), wrongTarget.deps);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({outcome:"do_not_resend"});
    expect(wrongTarget.deps.journal.confirmDirectReceipt).not.toHaveBeenCalled();
  });
});
