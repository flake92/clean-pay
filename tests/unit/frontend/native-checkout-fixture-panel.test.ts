// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NativeCheckoutFixturePanel } from "@/app/cabinet/native-checkout-fixture-panel";

const props = { enabled: true, sessionScope: "a".repeat(32),
  selection: { planId: 8, durationDays: 30, amountMinor: 1250 } };

afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); vi.restoreAllMocks();
});

it("renders nothing when disabled or badly scoped", () => {
  const { container, rerender } = render(createElement(NativeCheckoutFixturePanel, { ...props, enabled: false }));
  expect(container.textContent).toBe("");
  rerender(createElement(NativeCheckoutFixturePanel, { ...props, sessionScope: "7" }));
  expect(container.textContent).toBe("");
});

it("clicks once, reuses the same key across a remount, and never opens a provider link", async () => {
  let finish: (r: Response) => void = () => { throw Error("not started"); };
  const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ outcome: "order_confirmed", order_id: 87, confirmation_url: "https://provider.test" }));
  vi.stubGlobal("fetch", fetcher);
  const x = render(createElement(NativeCheckoutFixturePanel, props));
  fireEvent.click(screen.getByRole("button"));
  fireEvent.click(screen.getByRole("button"));
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => finish(Response.json({ outcome: "do_not_resend" }, { status: 409 })));
  x.unmount();
  render(createElement(NativeCheckoutFixturePanel, props));
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("№87"));
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0][0]).toBe("/cabinet/checkout/rehearsal");
  expect(fetcher.mock.calls[0][1].body).toBe(fetcher.mock.calls[1][1].body);
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({
    plan_id: 8, duration_days: 30, approved_price_minor: 1250,
  });
  expect(screen.queryByRole("link")).toBeNull();
});

it("stops on logout and does not invent a fresh order after a stale quote", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ outcome: "price_changed" }, { status: 409 }));
  vi.stubGlobal("fetch", fetcher);
  const x = render(createElement(NativeCheckoutFixturePanel, props));
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Сессия завершена"));
  expect(screen.queryByRole("button")).toBeNull();
  x.unmount();
  render(createElement(NativeCheckoutFixturePanel, { ...props, sessionScope: "b".repeat(32) }));
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Цена изменилась"));
  expect(screen.queryByRole("button")).toBeNull();
  expect(fetcher.mock.calls[0][1].body).not.toBe(fetcher.mock.calls[1][1].body);
});


it("never displays the previous account's result after the server changes scope", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
    Response.json({ outcome: "order_confirmed", order_id: 87 }),
  ));
  const fixture = render(createElement(NativeCheckoutFixturePanel, props));
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("№87"));
  fixture.rerender(createElement(NativeCheckoutFixturePanel, { ...props, sessionScope: "c".repeat(32) }));
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("button").textContent).toContain("Оформить тестовый заказ");
});
