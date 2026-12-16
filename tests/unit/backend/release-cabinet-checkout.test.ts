import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  connect: vi.fn(), end: vi.fn(), query: vi.fn(), session: vi.fn(), upstream: vi.fn(),
  source: vi.fn(), handle: vi.fn(), checkout: vi.fn(),
}));
vi.mock("pg", () => ({
  Client: class { connect = mock.connect; end = mock.end; query = mock.query; },
}));
vi.mock("../../../src/app/_composition/remnashop-v1-runtime", () => ({
  getEnv: () => ({ publicAppUrl: "https://pay.ci.clean-pay.dev" }),
  credentialedFetch: mock.upstream,
  loadNativeSession: mock.session,
  nativeCabinetReadSessionEnabled: () => true,
  nativeOrigin: () => new URL("https://remnashop-cabinet.test:8443"),
  readNativeSessionHandle: mock.handle,
  validateRequestSource: mock.source,
}));
vi.mock("../../../src/backend/integrations/remnashop/native-checkout-http", () => ({
  handleNativeCheckout: mock.checkout,
}));

import { POST } from "../../../src/app/cabinet/checkout/rehearsal/route";

const request = () => new Request("https://pay.ci.clean-pay.dev/cabinet/checkout/rehearsal", { method: "POST" });

describe("release cabinet checkout fixture boundary", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_URL", "https://pay.ci.clean-pay.dev");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://pay.ci.clean-pay.dev");
    vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", "https://remnashop-cabinet.test:8443");
    vi.stubEnv("CLEAN_PAY_V1_ISOLATED_RELEASE_CABINET", "true");
    vi.stubEnv("CLEAN_PAY_V1_ISOLATED_RELEASE_CHECKOUT", "true");
    vi.stubEnv("CLEAN_PAY_V1_RELEASE_CHECKOUT_DB_URL",
      "postgresql://cleanpay_release_checkout_app:" + "a".repeat(64) + "@postgres:5432/cleanpay_release_checkout");
    mock.source.mockReturnValue({ ok: true });
    mock.handle.mockReturnValue("a".repeat(64));
    mock.session.mockResolvedValue({ userId: 7, canonicalEmail: "cabinet-owner@example.com", accessToken: "fixture" });
    mock.query.mockResolvedValue({ rows: [{ role: "cleanpay_release_checkout_app", database: "cleanpay_release_checkout" }] });
    mock.checkout.mockResolvedValue(new Response(null, { status: 201 }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["CLEAN_PAY_V1_ISOLATED_RELEASE_CHECKOUT", "false"],
    ["CLEAN_PAY_V1_API_ORIGIN", "https://another-fixture.test"],
    ["CLEAN_PAY_V1_RELEASE_CHECKOUT_DB_URL", ""],
  ])("closes before any dependency access when %s is wrong", async (name, value) => {
    vi.stubEnv(name, value);
    expect((await POST(request())).status).toBe(404);
    expect(mock.session).not.toHaveBeenCalled();
    expect(mock.connect).not.toHaveBeenCalled();
    expect(mock.upstream).not.toHaveBeenCalled();
  });

  it("rejects foreign source and non-fixture identities before accessing the database", async () => {
    mock.source.mockReturnValueOnce({ ok: false });
    expect((await POST(request())).status).toBe(403);
    mock.session.mockResolvedValueOnce({ userId: 7, canonicalEmail: "cabinet-peer@example.com" });
    expect((await POST(request())).status).toBe(401);
    expect(mock.connect).not.toHaveBeenCalled();
    expect(mock.upstream).not.toHaveBeenCalled();
  });

  it("rejects an incorrect database role even on the approved host", async () => {
    mock.query.mockResolvedValueOnce({ rows: [{ role: "postgres", database: "cleanpay_release_checkout" }] });
    expect((await POST(request())).status).toBe(503);
    expect(mock.checkout).not.toHaveBeenCalled();
    expect(mock.end).toHaveBeenCalledOnce();
  });

  it("requires a current owner session and keeps transport on the approved fixture", async () => {
    expect((await POST(request())).status).toBe(201);
    const deps = mock.checkout.mock.calls[0][1];
    expect(await deps.authorize()).toEqual({ userId: 7, accessToken: "fixture" });
    expect(await deps.isCurrent()).toBe(true);
    mock.session.mockResolvedValueOnce(null);
    expect(await deps.isCurrent()).toBe(false);
    expect(() => deps.send("https://unrelated.test/charge", "fixture", { method: "POST" })).toThrow();
    expect(() => deps.send("/api/v1/checkout", "wrong-token", { method: "POST" })).toThrow();
    expect(mock.upstream).not.toHaveBeenCalled();
    await deps.send("/api/v1/checkout", "fixture", { method: "POST", body: "{}" });
    expect(String(mock.upstream.mock.calls[0][0])).toBe("https://remnashop-cabinet.test:8443/api/v1/checkout");
  });
});
