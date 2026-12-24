/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { V1Purchase } from "@/app/_components/v1/v1-purchase";
import { V1Login } from "@/app/_components/v1/v1-login";
import { V1PaymentResult } from "@/app/_components/v1/v1-payment-result";
import { days, period } from "@/app/_components/v1/v1-api";

const answers: Record<string, () => Response> = {};
const fetchMock = vi.fn(async (path: string, init?: RequestInit) => { void init; return answers[path](); });
const calls = (path: string) => fetchMock.mock.calls.filter(call => call[0] === path).map(call => JSON.parse(String(call[1]?.body)));
const quote = (final_price: string) => Response.json({ base_price: "300", final_price, currency: "RUB", change_credit: "0", change_credit_days: 0 });

beforeEach(() => {
  fetchMock.mockClear(); vi.stubGlobal("fetch", fetchMock);
  Object.assign(answers, {
    "/auth/v1/session/catalog": () => Response.json({ items: [{ id: 5, name: "Про", durations: [{ days: 30,
      prices: [{ currency: "RUB", price: "300", discounted_price: null }] }] }] }),
    "/auth/v1/session/checkout/methods": () => Response.json({ items: [{ gateway_type: "YOOKASSA", currency: "RUB", method: null,
      name: "Карта", requires_email: true, is_recommended: true }] }),
    "/auth/v1/session/checkout/quote": () => quote("270"),
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function toPay() {
  render(createElement(V1Purchase, { purchase: { type: "NEW" }, email: "a@example.test", onClose: () => undefined }));
  fireEvent.click(await screen.findByRole("radio", { name: /1 месяц/u }));
  return screen.findByRole("button", { name: /Оплатить 270/u });
}

it("charges exactly the price it shows and repeats a lost answer as the same order", async () => {
  answers["/auth/v1/session/checkout"] = () => { throw new Error("network"); };
  const pay = await toPay();
  fireEvent.click(pay);
  await screen.findByText(/второй заказ не появится/u);
  fireEvent.click(pay);
  await waitFor(() => expect(calls("/auth/v1/session/checkout")).toHaveLength(2));
  const [first, second] = calls("/auth/v1/session/checkout");
  expect(second).toEqual(first);
  expect(first).toMatchObject({ expected_price: "270", customer_email: "a@example.test", selection: { plan_id: 5, subscription_id: null } });
});

it("shows a changed price and asks again under a new order", async () => {
  answers["/auth/v1/session/checkout"] = () => Response.json({ outcome: "price_changed" }, { status: 409 });
  const pay = await toPay();
  answers["/auth/v1/session/checkout/quote"] = () => quote("300");
  fireEvent.click(pay);
  fireEvent.click(await screen.findByRole("button", { name: /Оплатить 300/u }));
  await waitFor(() => expect(calls("/auth/v1/session/checkout")).toHaveLength(2));
  const [first, second] = calls("/auth/v1/session/checkout");
  expect(second.expected_price).toBe("300");
  expect(second.operation_id).not.toBe(first.operation_id);
});

it("keeps the letter after a mistyped code", async () => {
  answers["/auth/v1/email/request-code"] = () => new Response(null, { status: 204 });
  answers["/auth/v1/email/verify"] = () => new Response(null, { status: 422 });
  render(createElement(V1Login, { redirectTo: "/cabinet", email: true, telegram: false }));
  fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Получить код" }));
  fireEvent.change(await screen.findByLabelText("Код из письма"), { target: { value: "111111" } });
  fireEvent.click(screen.getByRole("button", { name: "Войти" }));
  await screen.findByText(/Код не подошёл/u);
  expect(screen.getByLabelText("Код из письма")).toBeTruthy();
});

it("tells the customer when the order is paid", async () => {
  answers["/auth/v1/session/transactions/status"] = () => Response.json({ status: "PAID" });
  render(createElement(V1PaymentResult, { orderId: 7 }));
  await screen.findByText(/Оплата получена/u);
  expect(calls("/auth/v1/session/transactions/status")).toEqual([{ transaction_id: 7 }]);
});

it("prints a plan's term the way RemnaShop counts it", () => {
  expect([0, 7, 30, 90, 180, 365, 730].map(period))
    .toEqual(["без срока", "7 дней", "1 месяц", "3 месяца", "6 месяцев", "1 год", "2 года"]);
  expect(days(30)).toBe("30 дней");
});

it("solves the captcha for the action the shop checks", async () => {
  // RemnaShop 1.3.1 refuses a token made for any other action, and with it every e-mail code.
  const widget = vi.fn((container: unknown, options: { action: string; callback: (token: string) => void }) => {
    void container; queueMicrotask(() => options.callback("solved")); return "widget";
  });
  vi.stubGlobal("turnstile", { render: widget, reset: vi.fn(), remove: vi.fn() });
  answers["/auth/v1/email/request-code"] = () => new Response(null, { status: 204 });
  render(createElement(V1Login, { redirectTo: "/cabinet", email: true, telegram: false, turnstileSiteKey: "site-key" }));
  await waitFor(() => expect(widget).toHaveBeenCalled());
  expect(widget.mock.calls[0][1].action).toBe("login_email");
  fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.test" } });
  await waitFor(() => expect((screen.getByRole("button", { name: "Получить код" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Получить код" }));
  await screen.findByLabelText("Код из письма");
  expect(calls("/auth/v1/email/request-code").at(-1)).toMatchObject({ captchaToken: "solved" });
});
