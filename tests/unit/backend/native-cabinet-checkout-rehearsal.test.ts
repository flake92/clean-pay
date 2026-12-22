import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNativeSession, loadNativeSession, nativeSessionCookie } from "@/backend/integrations/remnashop/native-cabinet-session";
import { makeNativeCabinetCheckoutRehearsal } from "../../../scripts/remnashop-v1/native-cabinet-checkout-rehearsal";

const fixtures = vi.hoisted(() => ({ store: new Map<string, string>() }));
vi.mock("@/backend/config/env", () => ({
  getEnv: () => ({ webRefreshKeyring: { primary: { id: "fixture", secret: "test-only-key-for-encryption" }, previous: [] } }),
}));
vi.mock("@/backend/cache/redis", () => ({
  redisCommand: async ([cmd, key, value]: string[]) => {
    if (cmd === "SET") {
      if (fixtures.store.has(key)) return null;
      fixtures.store.set(key, value);
      return "OK";
    }
    const result = fixtures.store.get(key) ?? null;
    if (cmd === "GETDEL") fixtures.store.delete(key);
    return result;
  },
}));

const cabinet = "https://127.0.0.1:51801/";
const upstream = "https://127.0.0.1:51802/";
const body = { operation_id: "11b40da9-e380-46ec-8d48-71226228f010", plan_id: 8, duration_days: 30, approved_price_minor: 1250 };
const claimId = "75276d03-e380-46ec-8d48-67226228f040";
async function fixture() {
  const session = await createNativeSession(new URL(upstream), {
    userId: 7, canonicalEmail: "buyer@example.test", accessToken: "fixture-bearer",
    refresh: "fixture-refresh", csrf: "fixture-csrf",
  }, 300);
  if (!session) throw new Error("synthetic session not created");
  const transport = vi.fn(async (target: URL, token: string) => {
    expect(target.origin + "/").toBe(upstream);
    expect(token).toBe("fixture-bearer");
    switch (target.pathname) {
      case "/api/v1/plans/catalog": return Response.json({ items: [{ id: 8, durations: [{ days: 30, prices: [{ currency: "RUB" }] }] }] });
      case "/api/v1/checkout/methods": return Response.json({ items: [{ gateway_type: "YOOKASSA", currency: "RUB", recurring_required: false }] });
      case "/api/v1/checkout/quote": return Response.json({ currency: "RUB", final_price: "12.50" });
      case "/api/v1/checkout": return Response.json({ order_id: 87, confirmation_url: "https://never-return.test" }, { status: 201 });
      case "/api/v1/transactions/me/87": return Response.json({ id: 87, plan_id: 8, duration_days: 30, currency: "RUB", gateway_type: "YOOKASSA", purchase_type: "NEW", status: "PENDING", target_subscription_id: null, final_price: "12.50" });
      default: throw new Error("unexpected path");
    }
  });
  const deps = { cabinetOrigin: cabinet, syntheticNativeOrigin: upstream, transport,
    journal: {
      claim: vi.fn().mockResolvedValue({ kind: "dispatch_once", claimId }),
      confirmDirectReceipt: vi.fn().mockResolvedValue(true),
      markUnknown: vi.fn().mockResolvedValue(undefined),
    },
    findOperation: vi.fn().mockResolvedValue({ kind: "missing" }),
  };
  return { deps, handler: makeNativeCabinetCheckoutRehearsal(deps), session };
}

function request(handle?: string, origin = new URL(cabinet).origin) {
  const headers = new Headers({ "content-type": "application/json", origin });
  if (handle) headers.set("cookie", nativeSessionCookie + "=" + handle);
  return new Request(cabinet + "cabinet/checkout/rehearsal", { method: "POST", headers, body: JSON.stringify(body) });
}

beforeEach(() => {
  fixtures.store.clear();
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION", "true");
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE", "true");
  vi.stubEnv("CLEAN_PAY_V1_CABINET_ORDER_FIXTURE", "true");
});
afterEach(() => vi.unstubAllEnvs());

it("requires the actual opaque session and returns only the fixture order number", async () => {
  const { handler, deps, session } = await fixture();
  const response = await handler(request(session.handle));
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ outcome: "order_confirmed", order_id: 87 });
  expect(deps.journal.claim).toHaveBeenCalledWith(
    expect.objectContaining({ accountId: 7, currency: "RUB", gateway: "YOOKASSA" }),
  );
  expect(deps.transport.mock.calls.filter(([url]) => url.pathname === "/api/v1/checkout")).toHaveLength(1);
});

it("never touches the journal or transport for missing, foreign, or revoked sessions", async () => {
  const { handler, deps, session } = await fixture();
  const foreign = await createNativeSession(new URL("https://127.0.0.1:51803/"), {
    userId: 7, canonicalEmail: "buyer@example.test", accessToken: "other-token", refresh: "other", csrf: "other-csrf",
  }, 300);
  expect((await handler(request())).status).toBe(401);
  expect((await handler(request(foreign?.handle))).status).toBe(401);
  expect((await handler(request(session.handle, "https://not-local.test"))).status).toBe(403);
  expect(await loadNativeSession(new URL(upstream), session.handle, true)).not.toBeNull();
  expect((await handler(request(session.handle))).status).toBe(401);
  expect(deps.transport).not.toHaveBeenCalled();
  expect(deps.journal.claim).not.toHaveBeenCalled();
});

it("has no working payment path outside test mode or for a non-loopback origin", async () => {
  const { handler, deps, session } = await fixture();
  const external = makeNativeCabinetCheckoutRehearsal({ ...deps, syntheticNativeOrigin: "https://external.test/" });
  expect((await external(request(session.handle))).status).toBe(404);
  vi.stubEnv("NODE_ENV", "production");
  expect((await handler(request(session.handle))).status).toBe(404);
  expect(deps.transport).not.toHaveBeenCalled();
});
