import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";

import { proxy } from "@/proxy";
import { remnashopV1RouteDecision } from "@/shared/edge/remnashop-v1-route-policy";

const decide = (method: string, path: string) => {
  const url = new URL(path, "https://pay.test");
  return remnashopV1RouteDecision(method, url.pathname, url.searchParams);
};

it.each(["/login", "/cabinet", "/tariffs", "/connect", "/referral", "/profile", "/profile/payments", "/notifications", "/payment/result?order_id=1", "/support", "/install", "/invite/abc", "/api/health",
  "/auth/v1/session"])("serves %s", path => { expect(decide("GET", path)).toEqual({ kind: "allow" }); });

it.each([
  ["/", "/login"], ["/?ref=ann002", "/invite/ann002"], ["/?ref=../x", "/login"], ["/register?redirect_to=%2Ftariffs", "/login"],
  ["/auth/telegram/webapp", "/login"], ["/extend", "/cabinet"], ["/gift/abc", "/cabinet"], ["/payment/success", "/cabinet"],
  ["/purchase?plan=pro", "/tariffs?plan=pro"], ["/purchase?plan=../x", "/tariffs"], ["/purchase", "/tariffs"],
  ["/?ad=vk_1", "/auth/v1/ad/vk_1"], ["/?ad=vk-1&ref=ann002", "/auth/v1/ad/vk-1?ref=ann002"], ["/?ad=a/b", "/login"], ["/unsubscribe?token=old", "/cabinet"],
  ["/?sub=7&renew=1", "/tariffs?renew=7"], ["/?sub=7", "/login"], ["/?sub=x&renew=1", "/login"], ["/invite/friends", "/referral"],
])("leads %s to %s", (path, to) => { expect(decide("GET", path)).toEqual({ kind: "redirect", to }); });

it.each([
  ["GET", "/auth/telegram/start"], ["GET", "/auth/session/refresh"], ["GET", "/api/me"], ["POST", "/login"], ["POST", "/cabinet"],
  ["POST", "/tariffs"], ["POST", "/cabinet/checkout/rehearsal"], ["POST", "/unsubscribe"], ["DELETE", "/api/health"],
])("closes %s %s, which would reach the fork API", (method, path) => {
  expect(decide(method, path)).toEqual({ kind: "missing" });
});

it("keeps internal services and both marketing opt-outs", () => {
  for (const [method, path] of [["POST", "/api/internal/payments/reconcile"], ["GET", "/api/internal/health/readiness"],
    ["POST", "/api/unsubscribe?token=x"], ["POST", "/unsubscribe?native=marketing"]]) {
    expect(decide(method, path)).toEqual({ kind: "allow" });
  }
});

beforeEach(() => { vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://pay.test"); });
const request = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) => new NextRequest("https://pay.test" + path, init);

it("applies only to v1 mode", async () => {
  expect((await proxy(request("/tariffs"))).headers.get("location")).toBeNull();
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1");
  const moved = await proxy(request("/extend"));
  expect([moved.status, moved.headers.get("location")]).toEqual([307, "https://pay.test/cabinet"]);
  const action = await proxy(request("/tariffs", { method: "POST", headers: { "next-action": "x", origin: "https://pay.test" }, body: "[]" }));
  expect(action.status).toBe(404);
  for (const path of ["/cabinet", "/tariffs?renew=7", "/profile/payments"]) {
    const page = await proxy(request(path));
    expect(page.headers.get("x-middleware-next")).toBe("1");
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    expect(page.headers.get("content-security-policy")).toBeTruthy();
  }
});

it("keeps old cookies, so that a rollback finds its customers signed in", async () => {
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1");
  const response = await proxy(request("/cabinet", { headers: { cookie: "clean_pay_access=x; clean_pay_refresh=y" } }));
  expect(response.headers.getSetCookie()).toEqual([]);
});
