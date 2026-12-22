import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isNativeMarketingCapability, nativeMarketingCapabilityFromQuery,
  nativeMarketingLandingDecision, nativeMarketingProofCookie, nativeMarketingNonceFromFragment,
} from "@/shared/edge/native-marketing-unsubscribe";

import { nativeMarketingUnsubscribeAction } from "@/app/actions/native-marketing-unsubscribe";

const fixture = vi.hoisted(() => ({ origin: "https://app.test", proof: "", deleteCookie: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ origin: fixture.origin, cookie: "fixture=must-not-forward" }),
  cookies: async () => ({ get: () => ({ value: fixture.proof }), set: fixture.deleteCookie }),
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const synthetic = "99103." + "a".repeat(43);
const nonce = "1".repeat(32);
const legacy = "99103.N." + "a".repeat(32);
const env = { NODE_ENV: "development", CLEAN_PAY_V1_MARKETING_UNSUBSCRIBE: "true" };
const query = (value: string) => new URLSearchParams({ token: value });

describe("manual native marketing landing", () => {
  it("only selects the explicit native link, never legacy or production", () => {
    expect(nativeMarketingLandingDecision(env, "GET", "/unsubscribe", query(synthetic))).toEqual({
      kind: "redirect", token: synthetic,
    });
    expect(nativeMarketingLandingDecision(env, "GET", "/unsubscribe", new URLSearchParams("native=marketing"))).toEqual({ kind: "render" });
    expect(nativeMarketingLandingDecision(env, "GET", "/unsubscribe", query(legacy))).toBeNull();
    expect(nativeMarketingLandingDecision(env, "POST", "/unsubscribe", query(synthetic))).toBeNull();
    expect(nativeMarketingLandingDecision(env, "GET", "/other", query(synthetic))).toBeNull();
    expect(nativeMarketingLandingDecision(env, "HEAD", "/unsubscribe", query(synthetic))).toEqual({kind:"reject",status:400});
    const mixed = query(synthetic); mixed.append("next", "/profile");
    expect(nativeMarketingLandingDecision(env, "GET", "/unsubscribe", mixed)).toEqual({kind:"reject",status:400});
    expect(nativeMarketingLandingDecision({ ...env, NODE_ENV: "production" }, "GET", "/unsubscribe", query(synthetic))).toEqual({kind:"reject",status:404});
    expect(nativeMarketingLandingDecision({}, "GET", "/unsubscribe", query(synthetic))).toEqual({kind:"reject",status:404});
  });

  it("rejects duplicated values, extra parameters and legacy capabilities", () => {
    const multi = query(synthetic); multi.append("token", synthetic);
    const extra = query(synthetic); extra.append("next", "/profile");
    expect(nativeMarketingCapabilityFromQuery(multi)).toBeNull();
    expect(nativeMarketingCapabilityFromQuery(extra)).toBeNull();
    expect(nativeMarketingCapabilityFromQuery(query(legacy))).toBeNull();
    expect(isNativeMarketingCapability([synthetic])).toBe(false);
  });

  it("only sends the native capability from a trusted enabled confirmation", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("CLEAN_PAY_V1_MARKETING_UNSUBSCRIBE", "true");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.test");
    vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", "https://stock.test");
    const transport = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", transport);
    fixture.proof = nonce + "~" + synthetic;
    fixture.deleteCookie.mockClear();
    expect(nativeMarketingNonceFromFragment(new URLSearchParams({ confirm: nonce }))).toBe(nonce);
    fixture.origin = "https://outside.test";
    expect(await nativeMarketingUnsubscribeAction(nonce)).toBe(403);
    fixture.origin = "https://app.test";
    expect(await nativeMarketingUnsubscribeAction("2".repeat(32))).toBe(400);
    expect(await nativeMarketingUnsubscribeAction(legacy)).toBe(400);
    expect(transport).not.toHaveBeenCalled();
    expect(await nativeMarketingUnsubscribeAction(nonce)).toBe(204);
    const [url, init] = transport.mock.calls[0];
    expect(String(url)).toBe("https://stock.test/api/v1/unsubscribe?token=" + synthetic);
    expect(init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error" });
    expect(init.headers).toBeUndefined();
    expect(init.body).toBeUndefined();
    expect(fixture.deleteCookie).toHaveBeenCalledWith(nativeMarketingProofCookie, "", expect.objectContaining({ secure: true, httpOnly: true, path: "/", maxAge: 0 }));
    vi.stubEnv("NODE_ENV", "production");
    expect(await nativeMarketingUnsubscribeAction(nonce)).toBe(404);
    expect(transport).toHaveBeenCalledTimes(1);
  });
});