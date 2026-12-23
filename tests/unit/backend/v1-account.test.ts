import { beforeEach, expect, it, vi } from "vitest";

import { GET as adLink } from "@/app/auth/v1/ad/[code]/route";
import { readInviteCodes } from "@/app/auth/v1/invite-codes";
import { POST as emailCode } from "@/app/auth/v1/session/account/email/code/route";
import { POST as emailVerify } from "@/app/auth/v1/session/account/email/verify/route";
import { POST as identities } from "@/app/auth/v1/session/account/identities/route";
import { POST as merge } from "@/app/auth/v1/session/account/merge/route";
import { POST as rename } from "@/app/auth/v1/session/account/name/route";
import { POST as telegramCheck } from "@/app/auth/v1/session/account/telegram/check/route";
import { POST as telegramStart } from "@/app/auth/v1/session/account/telegram/start/route";
import { POST as consents } from "@/app/auth/v1/session/consents/route";
import { POST as acceptConsents } from "@/app/auth/v1/session/consents/accept/route";
import { POST as createLink } from "@/app/auth/v1/session/invitations/links/create/route";
import { POST as links } from "@/app/auth/v1/session/invitations/links/route";
import { POST as savedMethods } from "@/app/auth/v1/session/saved-methods/route";
import { POST as removeMethod } from "@/app/auth/v1/session/saved-methods/remove/route";
import { POST as unlink } from "@/app/auth/v1/session/account/unlink/route";
import { POST as planByCode } from "@/app/auth/v1/session/catalog/plan/route";
import { redisCommand } from "@/backend/cache/redis";
import { createNativeSession, loadNativeSession, nativeSessionCookie, rememberNativeSessionEmail } from "@/backend/integrations/remnashop/native-cabinet-session";

vi.mock("@/backend/cache/redis", () => ({ redisCommand: vi.fn() }));
vi.mock("@/backend/limits/rate-limit", () => ({ assertRateLimit: vi.fn() }));

const origin = new URL("https://shop.test");
const redis = new Map<string, string>();
const upstream = vi.fn();
let handle: string;
const post = (route: (request: Request) => Promise<Response>, body: object = {}) =>
  route(new Request("https://pay.test/x", { method: "POST", body: JSON.stringify(body), headers: {
    origin: "https://pay.test", "content-type": "application/json", cookie: `${nativeSessionCookie}=${handle}` } }));
const sent = (index = 0) => ({ path: String(upstream.mock.calls[index][0]).replace("https://shop.test", ""),
  method: upstream.mock.calls[index][1].method, body: JSON.parse(upstream.mock.calls[index][1].body ?? "null") });
const me = (email: string | null, id = 7) => Response.json({ id, email });
const sessionEmail = async () => (await loadNativeSession(origin, handle))?.canonicalEmail;

beforeEach(async () => {
  redis.clear(); upstream.mockReset(); vi.stubGlobal("fetch", upstream);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1"); vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://pay.test");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", origin.origin); vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "p".repeat(32));
  vi.mocked(redisCommand).mockImplementation(async ([name, key, ...rest]) => {
    if (name === "SET") { redis.set(String(key), String(rest[0])); return "OK"; }
    if (name === "GET") return redis.get(String(key)) ?? null;
    if (name === "EVAL") {
      const [, target, before, after] = rest.map(String);
      if (redis.get(target) !== before) return 0;
      redis.set(target, after); return 1;
    }
    return null;
  });
  handle = (await createNativeSession(origin, { accessToken: "a.b.c", refresh: "r", csrf: "c", userId: 7, canonicalEmail: null }, 900))!.handle;
});

it("lists the ways in and hides an unusable answer", async () => {
  const items = [{ kind: "TELEGRAM", linked: true, label: "@ann", editable: true }];
  upstream.mockResolvedValueOnce(Response.json({ items, total: 1 }));
  const response = await post(identities);
  expect([response.status, await response.json()]).toEqual([200, { items }]);
  upstream.mockResolvedValueOnce(Response.json({ items: "?" }));
  expect(await (await post(identities)).json()).toEqual({ code: "UNAVAILABLE" });
  upstream.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect((await post(identities)).status).toBe(401);
});

it("links an address by code and shows it to support chat", async () => {
  upstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await post(emailCode, { email: " Ann@Example.test " })).status).toBe(204);
  expect(sent()).toEqual({ path: "/api/v1/users/me/identities/email/code", method: "POST", body: { email: "ann@example.test", locale: "ru" } });
  upstream.mockResolvedValueOnce(Response.json({ status: "linked", merge_token: null })).mockResolvedValueOnce(me("ann@example.test"));
  expect((await post(emailVerify, { email: "ann@example.test", code: "123456" })).status).toBe(200);
  expect(await sessionEmail()).toBe("ann@example.test");
});

it("passes on the shop's reason and keeps the session on a wrong code", async () => {
  upstream.mockResolvedValueOnce(Response.json({ code: "EMAIL_CODE_INVALID" }, { status: 400 }));
  const wrong = await post(emailVerify, { email: "a@example.test", code: "000000" });
  expect([wrong.status, await wrong.json()]).toEqual([409, { code: "EMAIL_CODE_INVALID" }]);
  upstream.mockResolvedValueOnce(new Response(null, { status: 429 }));
  expect(await (await post(emailVerify, { email: "a@example.test", code: "000000" })).json()).toEqual({ code: "RATE_LIMITED" });
  upstream.mockResolvedValueOnce(Response.json({ code: "INTERNAL" }, { status: 500 }));
  expect(await (await post(emailVerify, { email: "a@example.test", code: "000000" })).json()).toEqual({ code: "UNAVAILABLE" });
  expect((await post(emailVerify, { email: "a@example.test", code: "12" })).status).toBe(400);
});

it("waits for the bot, then offers a merge instead of doing it", async () => {
  upstream.mockResolvedValueOnce(Response.json({ bot_url: "https://t.me/shop_bot?start=webauth_t1", token: "t1", expires_in: 300 }));
  expect(await (await post(telegramStart)).json()).toMatchObject({ token: "t1" });
  expect(sent().body).toEqual({ confirm_in_bot: true });
  upstream.mockResolvedValueOnce(Response.json({ bot_url: "https://evil.test/?start=x", token: "t1", expires_in: 300 }));
  expect((await post(telegramStart)).status).toBe(409);
  upstream.mockResolvedValueOnce(Response.json({ result: null }));
  expect((await post(telegramCheck, { token: "t1" })).status).toBe(202);
  upstream.mockResolvedValueOnce(Response.json({ result: { status: "merge_required", merge_token: "m1", expires_in: 600,
    other: { subscriptions: 2, transactions: 5, referrals: 0, identities: [] } } }));
  expect(await (await post(telegramCheck, { token: "t1" })).json()).toEqual({ status: "merge_required", merge_token: "m1",
    other: { subscriptions: 2, transactions: 5 } });
  upstream.mockResolvedValueOnce(Response.json({ code: "DEEPLINK_DECLINED" }, { status: 400 }));
  expect(await (await post(telegramCheck, { token: "t1" })).json()).toEqual({ code: "DEEPLINK_DECLINED" });
});

it("merges only on a separate request and refreshes the address", async () => {
  upstream.mockResolvedValueOnce(me("old@example.test")).mockResolvedValueOnce(me("old@example.test"));
  expect((await post(merge, { merge_token: "m1" })).status).toBe(204);
  expect(sent()).toEqual({ path: "/api/v1/users/me/merge", method: "POST", body: { merge_token: "m1" } });
  expect(await sessionEmail()).toBe("old@example.test");
  upstream.mockResolvedValueOnce(Response.json({ code: "MERGE_TOKEN_INVALID" }, { status: 409 }));
  expect(await (await post(merge, { merge_token: "m1" })).json()).toEqual({ code: "MERGE_TOKEN_INVALID" });
});

it("unlinks an address, and a failed copy does not undo it", async () => {
  await rememberNativeSessionEmail(origin, handle, "ann@example.test");
  upstream.mockResolvedValueOnce(new Response(null, { status: 204 })).mockRejectedValueOnce(new Error("down"));
  expect((await post(unlink, { kind: "EMAIL" })).status).toBe(204);
  expect(sent()).toMatchObject({ path: "/api/v1/users/me/identities/email", method: "DELETE" });
  expect(await sessionEmail()).toBe("ann@example.test");
  upstream.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(me(null));
  await post(unlink, { kind: "EMAIL" });
  expect(await sessionEmail()).toBeNull();
  upstream.mockResolvedValueOnce(Response.json({ code: "LAST_SIGN_IN_METHOD" }, { status: 409 }));
  expect(await (await post(unlink, { kind: "TELEGRAM" })).json()).toEqual({ code: "LAST_SIGN_IN_METHOD" });
});

it("never copies another account's address", async () => {
  upstream.mockResolvedValueOnce(Response.json({ status: "linked" })).mockResolvedValueOnce(me("other@example.test", 8));
  await post(emailVerify, { email: "a@example.test", code: "123456" });
  expect(await sessionEmail()).toBeNull();
});

it("does not bring a closed session back", async () => {
  redis.clear();
  expect(await rememberNativeSessionEmail(origin, handle, "a@example.test")).toBe(false);
  expect(redis.size).toBe(0);
});

it("saves the name", async () => {
  upstream.mockResolvedValueOnce(me(null));
  expect((await post(rename, { name: " Анна " })).status).toBe(204);
  expect(sent()).toEqual({ path: "/api/v1/users/me", method: "PATCH", body: { name: "Анна" } });
  expect((await post(rename, { name: " " })).status).toBe(400);
});

it("opens a plan sold only by link", async () => {
  const item = { id: 5, name: "Про", type: "BOTH", is_trial: false, durations: [{ days: 30, prices: [{ currency: "RUB", price: "300", discounted_price: null }] }] };
  upstream.mockResolvedValueOnce(Response.json({ items: [item], total: 1, anchor_currency: "RUB" }));
  expect(await (await post(planByCode, { code: "x-1" })).json()).toEqual({ items: [item] });
  expect(sent().path).toBe("/api/v1/plans/catalog?plan_code=x-1");
  upstream.mockResolvedValueOnce(Response.json({ items: [{ ...item, is_trial: true }], total: 1, anchor_currency: "RUB" }));
  expect((await post(planByCode, { code: "x-1" })).status).toBe(502);
  upstream.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect((await post(planByCode, { code: "x-1" })).status).toBe(401);
});

it("remembers the advertising link until sign-in", async () => {
  const open = (code: string, query = "") => adLink(new Request("https://pay.test/auth/v1/ad/" + code + query), { params: Promise.resolve({ code }) });
  const response = await open("vk_1", "?ref=ann002");
  expect([response.status, response.headers.get("location")]).toEqual([303, "https://pay.test/login"]);
  const cookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  expect(await readInviteCodes(new Request("https://pay.test", { headers: { cookie } }), "https://pay.test")).toEqual({ ref: "ann002", ad: "vk_1" });
  expect(await readInviteCodes(new Request("https://pay.test"), "https://pay.test")).toEqual({});
  expect((await open("a b")).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "");
  expect((await open("vk_1")).status).toBe(404);
});

it("speaks RemnaShop 1.3: consents, one-time links and saved cards", async () => {
  const document = { revision_id: 5, kind: "PERSONAL_DATA_CONSENT", title: "Согласие", body: "Текст" };
  upstream.mockResolvedValueOnce(Response.json({ items: [{ ...document, created_at: "2026-12-23T10:00:00Z" }], total: 1, is_update: false }));
  expect(await (await post(consents)).json()).toEqual({ items: [document], is_update: false });
  upstream.mockResolvedValueOnce(Response.json({ items: [], total: 0, is_update: false }));
  expect((await post(acceptConsents, { revision_ids: [5] })).status).toBe(204);
  expect(sent(1)).toEqual({ path: "/api/v1/cabinet/legal/actions/accept", method: "POST", body: { locale: "ru", revision_ids: [5] } });
  upstream.mockResolvedValueOnce(Response.json({ code: "REFERRAL_INVITE_LIMIT" }, { status: 409 }));
  expect(await (await post(createLink)).json()).toEqual({ code: "REFERRAL_INVITE_LIMIT" });
  upstream.mockResolvedValueOnce(Response.json({ items: [{ token: "ABCDEF123456", expires_at: "2026-12-24T10:00:00Z" }], total: 1 }));
  expect((await post(links)).status).toBe(200);
  upstream.mockResolvedValueOnce(Response.json({ items: [{ id: 4, kind: null, last4: null, expiry_month: null, expiry_year: null, one_tap: true, auto_renew_subscription_ids: [] }], total: 1 }));
  expect((await (await post(savedMethods)).json()).items[0]).not.toHaveProperty("one_tap");
  upstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await post(removeMethod, { id: 4 })).status).toBe(204);
  expect(sent(5)).toMatchObject({ path: "/api/v1/saved-methods/me/4", method: "DELETE" });
  // RemnaShop 1.2 has none of them: the page simply shows nothing.
  upstream.mockResolvedValueOnce(Response.json({ detail: "Not Found" }, { status: 404 }));
  expect((await post(savedMethods)).status).toBe(404);
});
