/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { V1Cabinet } from "@/app/_components/v1/v1-cabinet";
import { ConsentGate, forgetConsent } from "@/app/_components/v1/v1-consent";
import { appLink, detectPlatform, V1Connect } from "@/app/_components/v1/v1-connect";
import { feedTarget } from "@/app/_components/v1/v1-notifications";
import { SavedMethods, V1Payments } from "@/app/_components/v1/v1-payments";
import { V1Referral } from "@/app/_components/v1/v1-referral";
import { forgetOverview, type Subscription } from "@/app/_components/v1/v1-store";
import { rewardTerms, subscriptionNotice, traffic } from "@/app/_components/v1/v1-subscription";
import { V1Support } from "@/app/_components/v1/v1-support";
import { V1Tariffs } from "@/app/_components/v1/v1-tariffs";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn() }), usePathname: () => "/cabinet" }));

const root = "/auth/v1/session";
const answers: Record<string, (body: Record<string, unknown>) => Response | Promise<Response>> = {};
const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
  const answer = answers[path];
  return answer ? answer(init?.body ? JSON.parse(String(init.body)) : {}) : new Response(null, { status: 502 });
});
const calls = (path: string) => fetchMock.mock.calls.filter(call => call[0] === path).map(call => JSON.parse(String(call[1]?.body)));
const day = 86_400_000;
const subscription = (values: Partial<Subscription> = {}): Subscription => ({
  id: 7, status: "ACTIVE", is_trial: false, is_unlimited: false, expire_at: new Date(Date.now() + 20.5 * day).toISOString(),
  effective_traffic_limit: 100, effective_device_limit: 3, used_traffic: 25 * 1024 ** 3, plan_name: "Про", plan_id: 5, paused_by_channel_leave: false, ...values,
});
const program = { enabled: true, reward_type: "EXTRA_DAYS" as const, reward_strategy: "AMOUNT", accrual_strategy: "FIRST_PAYMENT",
  reward_amounts: { 1: "7", 2: "3" }, max_level: 1, invitee_reward_type: "EXTRA_DAYS" as const, invitee_reward_amount: 3 };
const overview = (subscriptions: Subscription[]) => () => Response.json({
  profile: { id: 1, email: "a@example.test", name: "Анна", personal_discount: 5, purchase_discount: 0 }, subscriptions, trial: null, unread: 2,
  referral: { referral_code: "ann002", points: "0", bonus_days: 9, counts_by_level: { 1: 2 }, program },
  shop: { max_active_subscriptions: 5, payments_enabled: true, device_single_reset_enabled: true, device_all_reset_enabled: true, link_reset_enabled: true,
    referral_reset_enabled: true, bot_username: "shop_bot", channel_url: null, support_telegram: null, support_url: null },
});

beforeEach(() => {
  fetchMock.mockClear(); push.mockClear(); vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
  for (const key of Object.keys(answers)) delete answers[key];
  answers[root + "/overview"] = overview([subscription()]);
});
afterEach(() => { cleanup(); forgetOverview(); forgetConsent(); vi.unstubAllGlobals(); });

it("shows what is left and disconnects a device by its own id", async () => {
  const devices = `${root}/subscriptions/devices`;
  answers[`${devices}?subscription_id=7`] = () => Response.json({ items: [{ hwid: "hw-1", name: null, platform: "Android", device_model: "Pixel 9", last_fetched_at: "2026-12-01T10:00:00Z" }] });
  answers[devices + "/remove"] = () => new Response(null, { status: 204 });
  render(createElement(V1Cabinet));
  await screen.findByText("75 ГБ");
  expect(screen.getByText("20 дней")).toBeTruthy();
  fireEvent.click(await screen.findByText("Pixel 9"));
  fireEvent.click(await screen.findByRole("button", { name: "Отключить устройство", hidden: true }));
  expect(calls(devices + "/remove")).toEqual([]);
  fireEvent.click(await screen.findByRole("button", { name: "Отключить", hidden: true }));
  await waitFor(() => expect(calls(devices + "/remove")).toEqual([{ subscription_id: 7, hwid: "hw-1" }]));
});

it("warns about the end of a subscription and of its traffic", () => {
  const now = Date.now();
  expect(subscriptionNotice(subscription(), now)).toBeNull();
  expect(subscriptionNotice(subscription({ expire_at: new Date(now + 2.5 * day).toISOString() }), now)).toMatchObject({ tone: "warning", action: "renew" });
  expect(subscriptionNotice(subscription({ status: "EXPIRED", is_trial: true }), now)).toMatchObject({ tone: "error", action: "buy" });
  expect(subscriptionNotice(subscription({ used_traffic: 95 * 1024 ** 3 }), now)?.title).toBe("Заканчивается трафик");
  expect(subscriptionNotice(subscription({ paused_by_channel_leave: true }), now)?.action).toBe("channel");
  expect(traffic(subscription({ effective_traffic_limit: 0 }))).toMatchObject({ limit: null, percent: null });
  expect(traffic(subscription({ used_traffic: null }))).toMatchObject({ used: null, left: null });
});

it("asks a customer with a subscription before selling a second one", async () => {
  answers[root + "/catalog"] = () => Response.json({ items: [{ id: 5, name: "Про", device_limit: 3, traffic_limit: 0, durations: [
    { days: 30, prices: [{ currency: "RUB", price: "300", discounted_price: null }] },
    { days: 365, prices: [{ currency: "RUB", price: "3600", discounted_price: "2400" }] }] }] });
  answers[root + "/checkout/methods"] = () => Response.json({ items: [] });
  render(createElement(V1Tariffs));
  fireEvent.click(await screen.findByRole("button", { name: "Продлить" }));
  expect(push).toHaveBeenCalledWith("/tariffs?renew=7");
  expect(calls(root + "/catalog")).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Купить ещё одну" }));
  expect(await screen.findByRole("radio", { name: /1 год.*−33%/u })).toBeTruthy();
  expect(screen.getByText("Безлимитный трафик")).toBeTruthy();
});

it("offers a new purchase when the address names someone else's subscription", async () => {
  answers[root + "/overview"] = overview([]);
  answers[root + "/catalog"] = () => Response.json({ items: [] });
  answers[root + "/checkout/methods"] = () => Response.json({ items: [] });
  render(createElement(V1Tariffs, { renewId: 99 }));
  await screen.findByText("Подходящих тарифов сейчас нет.");
});

const guide = { platforms: [{ id: "android", apps: [{ id: "happ", name: "Happ", featured: true, steps: [
  { title: { ru: "Установите приложение" }, body: null, icon: "download", buttons: [{ kind: "external", label: { ru: "Google Play" }, url: "https://play.example/app" }] },
  { title: { ru: "Добавьте подписку" }, body: null, icon: "plus", buttons: [{ kind: "deep_link", label: { ru: "Добавить" }, template: "happ://add/{{SUBSCRIPTION_LINK}}", encode: "raw" }] }] }] }] };

it("leads through the steps of the guide", async () => {
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)", maxTouchPoints: 5 });
  answers[root + "/connect-guide"] = () => Response.json(guide);
  answers[`${root}/subscriptions/connect?subscription_id=7`] = () => Response.json({ url: "https://sub.example/abc" });
  render(createElement(V1Connect, { subscriptionId: 7 }));
  fireEvent.click(await screen.findByRole("button", { name: "Настроить на этом устройстве" }));
  expect(screen.getByRole("link", { name: "Google Play" }).getAttribute("href")).toBe("https://play.example/app");
  fireEvent.click(screen.getByRole("button", { name: "Следующий шаг" }));
  expect(screen.getByRole("link", { name: "Добавить" }).getAttribute("href")).toBe("happ://add/https://sub.example/abc");
});

it("opens Happ with its encrypted link and leaves other apps the plain one", async () => {
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)", maxTouchPoints: 5 });
  answers[root + "/connect-guide"] = () => Response.json(guide);
  answers[`${root}/subscriptions/connect?subscription_id=7`] = () => Response.json({ url: "https://sub.example/abc", happ: "happ://crypt4/c2VjcmV0" });
  render(createElement(V1Connect, { subscriptionId: 7 }));
  fireEvent.click(await screen.findByRole("button", { name: "Настроить на этом устройстве" }));
  fireEvent.click(screen.getByRole("button", { name: "Следующий шаг" }));
  expect(screen.getByRole("link", { name: "Добавить" }).getAttribute("href")).toBe("happ://crypt4/c2VjcmV0");
  expect(screen.getByDisplayValue("https://sub.example/abc")).toBeTruthy();
  expect(appLink("incy://add/{{SUBSCRIPTION_LINK}}", "raw", "https://a.b/c", "happ://crypt4/x")).toBe("incy://add/https://a.b/c");
});

it("still gives the link and its QR code without a guide", async () => {
  answers[`${root}/subscriptions/connect?subscription_id=7`] = () => Response.json({ url: "https://sub.example/abc" });
  render(createElement(V1Connect, { subscriptionId: 7 }));
  expect(await screen.findByDisplayValue("https://sub.example/abc")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Показать QR-код" }));
  expect(screen.getByRole("img", { name: /QR-код/u })).toBeTruthy();
});

it("recognises the platform and encodes a link the way the app wants it", () => {
  expect([["Mozilla (iPhone; CPU iPhone OS 18)"], ["Mozilla (Macintosh; Intel Mac OS X)", 5], ["Mozilla (Macintosh; Intel Mac OS X)"], ["Mozilla (Windows NT 10.0)"],
    ["Mozilla (Linux; Android 14; BRAVIA 4K)"], ["Mozilla (X11; Linux x86_64)"], ["other"]].map(([agent, touches]) => detectPlatform(String(agent), Number(touches ?? 0))))
    .toEqual(["ios", "ios", "macos", "windows", "androidtv", "linux", null]);
  expect(appLink("app://add?url={{SUBSCRIPTION_LINK}}", "component", "https://a.b/c?d=1&$&")).toBe("app://add?url=https%3A%2F%2Fa.b%2Fc%3Fd%3D1%26%24%26");
  expect(appLink("app://{{SUBSCRIPTION_LINK}}", "raw", "https://a.b/$&")).toBe("app://https://a.b/$&");
});

it("shows both invitation links and spends bonus days once", async () => {
  answers[root + "/invitations/friends"] = () => Response.json({ items: [{ name: "Борис", level: 1, created_at: "2026-12-01T10:00:00Z", reward_amounts: { EXTRA_DAYS: "7" } }], total: 1 });
  answers[root + "/invitations/targets"] = () => Response.json({ subscription_ids: [7] });
  answers[root + "/invitations/redeem"] = () => new Response(null, { status: 204 });
  render(createElement(V1Referral, { inviteBase: "https://pay.test" }));
  expect(await screen.findByDisplayValue("https://pay.test/invite/ann002")).toBeTruthy();
  expect(screen.getByDisplayValue("https://t.me/shop_bot?start=ref_ann002")).toBeTruthy();
  await screen.findByText("Борис");
  fireEvent.click(screen.getByRole("button", { name: "Применить дни" }));
  fireEvent.change(await screen.findByLabelText(/Сколько дней/u), { target: { value: "4" } });
  fireEvent.click(screen.getByRole("button", { name: "Применить", hidden: true }));
  await screen.findByText("Подписка продлена на 4 дня.");
  expect(calls(root + "/invitations/redeem")).toEqual([{ subscription_id: 7, days: 4 }]);
});

it("promises no reward for a level above the program's depth", () => {
  expect(rewardTerms(program)).toBe("7 дней за оплату друга");
  expect(rewardTerms(program, 2)).toBeNull();
  expect(rewardTerms({ ...program, reward_strategy: "PERCENT", reward_type: "POINTS" })).toBe("7% от оплаты друга баллами");
});

it("loads payments page by page", async () => {
  const order = (id: number) => ({ id, status: "PAID", final_price: "300", currency: "RUB", purchase_type: "RENEW", plan_name: "Про", duration_days: 30, created_at: "2026-12-01T10:00:00Z", gateway_type: "YOOKASSA" });
  answers[root + "/payments"] = ({ page }) => Response.json({ total: 21, items: page === 1 ? Array.from({ length: 20 }, (_, index) => order(40 - index)) : [order(21), order(20)] });
  render(createElement(V1Payments));
  fireEvent.click(await screen.findByRole("button", { name: "Показать ещё" }));
  await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(21));
  expect(screen.queryByRole("button", { name: "Показать ещё" })).toBeNull();
});

it("turns the shop's own addresses into ours and drops foreign ones", () => {
  expect(["/?sub=7&renew=1", "/?sub=7", "/purchase?x=1", "/invite/friends", "/profile/payments?id=2", "/unknown", "https://evil.test/", "javascript:alert(1)"].map(feedTarget))
    .toEqual(["/tariffs?renew=7", "/cabinet", "/tariffs", "/referral", "/profile/payments", "/cabinet", null, null]);
});

it("shows only the contacts the shop has published", () => {
  const none = { enabled: true, email: null, telegramUsername: null, faqUrl: null, liveChatEnabled: false };
  const { rerender } = render(createElement(V1Support, { support: none }));
  expect(screen.getByText("Контакты поддержки пока не опубликованы.")).toBeTruthy();
  rerender(createElement(V1Support, { support: { ...none, email: "help@example.test", telegramUsername: "@shop_help" } }));
  expect(screen.getByRole("link", { name: "Написать: Почта" }).getAttribute("href")).toBe("mailto:help@example.test");
  expect(screen.getByRole("link", { name: "Открыть: Telegram" }).getAttribute("href")).toBe("https://t.me/shop_help");
  expect(screen.queryByText("Контакты поддержки пока не опубликованы.")).toBeNull();
});

it("switches automatic renewal off from its line", async () => {
  const path = `${root}/subscriptions/auto-renew`;
  answers[path] = () => Response.json({ enabled: true, available: true, can_disable: true, paused: false, retrying: false, payment_pending: false });
  answers[path + "/set"] = () => new Response(null, { status: 204 });
  render(createElement(V1Cabinet));
  fireEvent.click(await screen.findByRole("button", { name: "Выключить автопродление" }));
  await waitFor(() => expect(calls(path + "/set")).toEqual([{ subscription_id: 7, enabled: false }]));
});

it("explains a pause, still offers a renewal and hides what cannot work", async () => {
  const held = subscription({ status: "DISABLED", held: true, hold_until: "2027-01-05T10:00:00Z", hold_reason: "SHARING" });
  expect(subscriptionNotice(held)).toMatchObject({ title: "Подписка на паузе до 5 января 2027 г.", action: "support" });
  expect(subscriptionNotice(held)?.hint).toContain("Доступом пользуются другие люди. ");
  expect(subscriptionNotice({ ...held, hold_until: null, hold_reason: "SOMETHING_NEW" })).toMatchObject({ title: "Подписка на паузе", hint: "Есть вопросы? Напишите в поддержку" });
  expect(subscriptionNotice({ ...held, hold_comment: "Ждём ответа банка." })?.hint).toContain("Ждём ответа банка. Есть");
  answers[root + "/overview"] = overview([held]);
  render(createElement(V1Cabinet));
  expect(await screen.findByText("Продлить")).toBeTruthy();
  expect(screen.queryByText("Подключить к устройству")).toBeNull();
});

it("makes a separate link for every friend when the shop asks for it", async () => {
  answers[root + "/overview"] = async () => {
    const body = await overview([subscription()])().json();
    body.referral.referral_code = null;
    Object.assign(body.referral.program, { link_mode: "ONE_TIME", invite_max_active: 1, invitee_reward_trigger: "FIRST_PURCHASE" });
    return Response.json(body);
  };
  let items: object[] = [];
  answers[root + "/invitations/links"] = () => Response.json({ items });
  answers[root + "/invitations/links/create"] = () => { items = [{ token: "ABCDEF123456", expires_at: "2027-01-05T10:00:00Z" }]; return new Response(null, { status: 204 }); };
  answers[root + "/invitations/friends"] = () => Response.json({ items: [], total: 0 });
  render(createElement(V1Referral, { inviteBase: "https://pay.test" }));
  fireEvent.click(await screen.findByRole("button", { name: "Создать ссылку" }));
  expect(await screen.findByDisplayValue("https://pay.test/invite/ABCDEF123456")).toBeTruthy();
  expect(screen.getByDisplayValue("https://t.me/shop_bot?start=ref_ABCDEF123456")).toBeTruthy();
  expect(screen.queryByDisplayValue(/ann002/u)).toBeNull();
  expect((screen.getByRole("button", { name: "Создать ссылку" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText("Как это работает?"));
  expect(await screen.findByText("После первой оплаты он получит 3 дня.")).toBeTruthy();
});

it("removes a saved card only after a warning about auto-renewal", async () => {
  let items = [{ id: 4, kind: "BANK_CARD", last4: "4444", expiry_month: 3, expiry_year: 2029, auto_renew_subscription_ids: [7] }];
  answers[root + "/saved-methods"] = () => Response.json({ items });
  answers[root + "/saved-methods/remove"] = () => { items = []; return new Response(null, { status: 204 }); };
  render(createElement(SavedMethods));
  expect(await screen.findByText("до 03/29 · используется для автопродления")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Удалить: Банковская карта •• 4444" }));
  expect(await screen.findByText(/Автопродление, которое на нём держится, выключится/u)).toBeTruthy();
  expect(calls(root + "/saved-methods/remove")).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Удалить", hidden: true }));
  await waitFor(() => expect(screen.queryByText("Сохранённые способы оплаты")).toBeNull());
  expect(calls(root + "/saved-methods/remove")).toEqual([{ id: 4 }]);
});

it("holds the cabinet until the documents are accepted, one step after another", async () => {
  const steps = [[{ revision_id: 3, kind: "USER_AGREEMENT", title: "Соглашение", body: "Текст" }],
    [{ revision_id: 5, kind: "PERSONAL_DATA_CONSENT", title: "Согласие", body: "Данные" }], []];
  answers[root + "/consents"] = () => Response.json({ items: steps[0], is_update: false });
  answers[root + "/consents/accept"] = () => { steps.shift(); return new Response(null, { status: 204 }); };
  render(createElement(ConsentGate, { onSignOut: vi.fn() }, "Кабинет"));
  fireEvent.click(await screen.findByRole("button", { name: "Принимаю" }));
  expect(screen.queryByText("Кабинет")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Даю согласие" }));
  expect(await screen.findByText("Кабинет")).toBeTruthy();
  expect(calls(root + "/consents/accept")).toEqual([{ revision_ids: [3] }, { revision_ids: [5] }]);
});

it("does not close the cabinet when the shop does not say what to accept", async () => {
  render(createElement(ConsentGate, { onSignOut: vi.fn() }, "Кабинет"));
  await waitFor(() => expect(calls(root + "/consents")).toHaveLength(1));
  expect(screen.getByText("Кабинет")).toBeTruthy();
});
