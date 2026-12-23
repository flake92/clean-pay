/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { V1Account } from "@/app/_components/v1/v1-account";
import { V1Purchase } from "@/app/_components/v1/v1-purchase";

const root = "/auth/v1/session/account";
const answers: Record<string, () => Response> = {};
const fetchMock = vi.fn(async (path: string, init?: RequestInit) => { void init; return answers[path](); });
const calls = (path: string) => fetchMock.mock.calls.filter(call => call[0] === path).map(call => JSON.parse(String(call[1]?.body)));
const done = () => new Response(null, { status: 204 });
const refused = (code: string) => () => Response.json({ code }, { status: 409 });
const onChanged = vi.fn();
const ways = (telegram: boolean, email: boolean) => () => Response.json({ items: [
  { kind: "TELEGRAM", linked: telegram, label: telegram ? "@ann" : null, editable: true },
  { kind: "EMAIL", linked: email, label: email ? "a@example.test" : null, editable: true },
  { kind: "GOOGLE", linked: false, label: null, editable: true }] });
const show = () => render(createElement(V1Account, { name: "Анна", onChanged }));

beforeEach(() => { fetchMock.mockClear(); onChanged.mockClear(); vi.stubGlobal("fetch", fetchMock); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("never offers to remove the only way in", async () => {
  answers[root + "/identities"] = ways(true, false);
  show();
  await screen.findByText("@ann");
  expect(screen.queryByRole("button", { name: "Отвязать" })).toBeNull();
  expect(screen.queryByText("Google")).toBeNull();
});

it("links an address and asks before merging two accounts", async () => {
  answers[root + "/identities"] = ways(true, false);
  answers[root + "/email/code"] = done;
  answers[root + "/email/verify"] = refused("EMAIL_CODE_INVALID");
  answers[root + "/merge"] = done;
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Привязать E-mail" }));
  fireEvent.change(screen.getByLabelText("Новый e-mail"), { target: { value: "a@example.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Получить код" }));
  fireEvent.change(await screen.findByLabelText("Код из письма"), { target: { value: "111111" } });
  fireEvent.click(screen.getByRole("button", { name: "Подтвердить" }));
  await screen.findByText(/Код не подошёл/u);
  answers[root + "/email/verify"] = () => Response.json({ status: "merge_required", merge_token: "m1", other: { subscriptions: 2, transactions: 5 } });
  fireEvent.change(screen.getByLabelText("Код из письма"), { target: { value: "222222" } });
  fireEvent.click(screen.getByRole("button", { name: "Подтвердить" }));
  await screen.findByText(/подписок: 2, платежей: 5/u);
  expect(calls(root + "/merge")).toEqual([]);
  answers[root + "/identities"] = ways(true, true);
  fireEvent.click(screen.getByRole("button", { name: "Объединить" }));
  await screen.findByText("Аккаунты объединены.");
  expect(calls(root + "/merge")).toEqual([{ merge_token: "m1" }]);
  expect(onChanged).toHaveBeenCalled();
});

it("finishes the Telegram link even when the answer was lost", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  answers[root + "/identities"] = ways(false, true);
  answers[root + "/telegram/start"] = () => Response.json({ bot_url: "https://t.me/shop_bot?start=t", token: "t", expires_in: 300 });
  answers[root + "/telegram/check"] = () => new Response(null, { status: 202 });
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Привязать Telegram" }));
  await screen.findByRole("link", { name: "Открыть Telegram" });
  await act(() => vi.advanceTimersByTimeAsync(2600));
  expect(calls(root + "/telegram/check")).toEqual([{ token: "t" }]);
  answers[root + "/telegram/check"] = refused("DEEPLINK_EXPIRED");
  answers[root + "/identities"] = ways(true, true);
  await act(() => vi.advanceTimersByTimeAsync(2600));
  await screen.findByText(/теперь можно входить/u);
});

it("explains a refusal in the bot", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  answers[root + "/identities"] = ways(false, true);
  answers[root + "/telegram/start"] = () => Response.json({ bot_url: "https://t.me/shop_bot?start=t", token: "t", expires_in: 300 });
  answers[root + "/telegram/check"] = refused("DEEPLINK_DECLINED");
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Привязать Telegram" }));
  await screen.findByRole("link", { name: "Открыть Telegram" });
  await act(() => vi.advanceTimersByTimeAsync(2600));
  await screen.findByText("Привязка отклонена в Telegram.");
});

it("removes a way in and saves the name", async () => {
  answers[root + "/identities"] = ways(true, true);
  answers[root + "/unlink"] = done;
  answers[root + "/name"] = done;
  show();
  fireEvent.click((await screen.findAllByRole("button", { name: "Отвязать" }))[0]);
  expect(calls(root + "/unlink")).toEqual([]);
  fireEvent.click(await screen.findByRole("button", { name: "Да, отвязать" }));
  await screen.findByText("Telegram отвязан.");
  expect(calls(root + "/unlink")).toEqual([{ kind: "TELEGRAM" }]);
  fireEvent.change(screen.getByRole("textbox", { name: "Имя" }), { target: { value: "Аня " } });
  fireEvent.click(screen.getByRole("button", { name: "Сохранить имя" }));
  await waitFor(() => expect(calls(root + "/name")).toEqual([{ name: "Аня" }]));
});

it("prices and orders a shared plan together with its code", async () => {
  answers["/auth/v1/session/catalog/plan"] = () => Response.json({ items: [{ id: 5, name: "Про", durations: [{ days: 30,
    prices: [{ currency: "RUB", price: "300", discounted_price: null }] }] }] });
  answers["/auth/v1/session/checkout/methods"] = () => Response.json({ items: [{ gateway_type: "YOOKASSA", currency: "RUB", method: null,
    name: "Карта", requires_email: false, is_recommended: true }] });
  answers["/auth/v1/session/checkout/quote"] = refused("x");
  render(createElement(V1Purchase, { purchase: { type: "NEW", planCode: "x-1" }, email: null, onClose: () => undefined }));
  fireEvent.click(await screen.findByRole("radio", { name: /1 месяц/u }));
  await waitFor(() => expect(calls("/auth/v1/session/checkout/quote")).toHaveLength(1));
  expect(calls("/auth/v1/session/checkout/quote")[0]).toMatchObject({ plan_id: 5, plan_code: "x-1", subscription_id: null });
});
