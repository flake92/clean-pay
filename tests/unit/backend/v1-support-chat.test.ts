import { beforeEach, expect, it, vi } from "vitest";

import { POST as context } from "@/app/auth/v1/session/support/context/route";
import { POST as identity } from "@/app/auth/v1/session/support/identity/route";
import { redisCommand } from "@/backend/cache/redis";
import { createNativeSession, nativeSessionCookie } from "@/backend/integrations/remnashop/native-cabinet-session";
import { remnashopV1RouteDecision } from "@/shared/edge/remnashop-v1-route-policy";

const mocks = vi.hoisted(() => ({ conversation: "chat.token" as string | undefined }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) =>
  name === "cw_conversation" && mocks.conversation ? { value: mocks.conversation } : undefined }) }));
vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", async original => ({ ...await original<object>(), assertRateLimit: vi.fn() }));
vi.mock("@/backend/config/env", async original => {
  const actual = await original<typeof import("@/backend/config/env")>();
  return { ...actual, getEnv: () => ({ ...actual.getEnv(), chatwoot: {
    baseUrl: "https://chat.test", websiteToken: "website", hmacToken: "hmac" } }) };
});

const origin = new URL("https://shop.test");
const redis = new Map<string, string>();
const upstream = vi.fn();
let handle: string;
const post = (route: (request: Request) => Promise<Response>, from = "https://pay.test") =>
  route(new Request("https://pay.test/x", { method: "POST", body: "{}", headers: {
    origin: from, "content-type": "application/json", cookie: `${nativeSessionCookie}=${handle}` } }));
const verdict = async () => (await (await post(identity)).json()).result;

beforeEach(async () => {
  redis.clear(); upstream.mockReset(); mocks.conversation = "chat.token"; vi.stubGlobal("fetch", upstream);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1"); vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://pay.test");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", origin.origin); vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "p".repeat(32));
  vi.mocked(redisCommand).mockImplementation(async ([name, id, value]) => {
    if (name === "SET") { redis.set(String(id), String(value)); return "OK"; }
    if (name === "EVAL") return 1;
    return name === "GET" ? redis.get(String(id)) ?? null : null;
  });
  handle = (await createNativeSession(origin, { accessToken: "a.b.c", refresh: "r", csrf: "c", userId: 7, canonicalEmail: null }, 900))!.handle;
});

it("confirms the customer's own chat and resets one left by another account", async () => {
  upstream.mockImplementation(async () => Response.json({ identifier: "remnashop-7" }));
  expect(await verdict()).toBe("confirmed");
  const [url, init] = upstream.mock.calls[0];
  expect(String(url)).toBe("https://chat.test/api/v1/widget/contact?website_token=website");
  expect(new Headers(init.headers).get("x-auth-token")).toBe("chat.token");
  expect(new Headers(init.headers).has("authorization")).toBe(false);
  upstream.mockImplementation(async () => Response.json({ identifier: "old-cabinet-user" }));
  expect(await verdict()).toBe("reset_required");
});

it("keeps waiting while the chat has no owner or does not answer", async () => {
  upstream.mockImplementation(async () => Response.json({ identifier: null }));
  expect(await verdict()).toBe("pending");
  upstream.mockImplementation(async () => new Response(null, { status: 500 }));
  expect(await verdict()).toBe("pending");
  mocks.conversation = undefined; upstream.mockReset();
  expect(await verdict()).toBe("pending");
  expect(upstream).not.toHaveBeenCalled();
});

it("tells the operator about the longest subscription and the last payment", async () => {
  const subscription = (id: number, plan_name: string, expire_at: string) => ({ id, status: "ACTIVE", is_trial: false,
    is_unlimited: false, expire_at, effective_traffic_limit: 0, effective_device_limit: 3, plan_name, plan_id: 1, paused_by_channel_leave: false });
  let orders: Response | null = Response.json({ items: [{ id: 5, status: "FAILED", final_price: "290", currency: "RUB", purchase_type: "NEW",
    plan_name: "Long", duration_days: 30, created_at: "2026-12-20T10:00:00Z" }] });
  upstream.mockImplementation(async (url: URL) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/users/me") return Response.json({ id: 7, email: null });
    if (path === "/api/v1/subscriptions/me") return Response.json({ items: [
      subscription(1, "Short", "2020-01-01T00:00:00Z"), subscription(2, "Long", "2099-01-01T00:00:00Z")] });
    return path === "/api/v1/transactions/me" && orders ? orders : new Response(null, { status: 500 });
  });
  const answer = await (await post(context)).json();
  expect(answer.customAttributes).toMatchObject({ subscription_plan: "Long", subscription_context_status: "ready",
    payment_context_status: "ready", last_payment_status: "FAILED", last_payment_amount: "290 RUB" });
  expect(answer.managedLabels).toEqual([{ name: "subscription_expired", enabled: false }, { name: "payment_problem", enabled: true }]);
  orders = null;
  const partial = await (await post(context)).json();
  expect(partial.customAttributes).toMatchObject({ subscription_plan: "Long", payment_context_status: "unavailable" });
});

it("is open in the v1 route policy, but not to another site or the fork mode", async () => {
  expect(remnashopV1RouteDecision("POST", "/auth/v1/session/support/identity", new URLSearchParams())).toEqual({ kind: "allow" });
  expect((await post(identity, "https://evil.test")).status).toBe(403);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "");
  expect((await post(identity)).status).toBe(404);
  expect((await post(context)).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
});
