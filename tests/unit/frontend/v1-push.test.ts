/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { v1Push } from "@/app/_components/v1/v1-push";
import { PushNotificationsCard } from "@/frontend/components/push-notifications-card";
import { releaseDevicePush } from "@/frontend/lib/push-logout";

vi.mock("@/app/actions/notifications", () => ({
  loadPushSetupAction: vi.fn(), savePushSubscriptionAction: vi.fn(), removePushSubscriptionAction: vi.fn(),
}));

const key = "BAEC_-8";
const root = "/auth/v1/session/push";
const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
  void init;
  return path.endsWith("/setup") ? Response.json({ public_key: key }) : new Response(null, { status: 204 });
});
const calls = (name: string) => fetchMock.mock.calls.filter(([path]) => path === `${root}/${name}`)
  .map(([, init]) => JSON.parse(String(init?.body)));
const permission = { value: "default" };
let current: object | null;
const unsubscribe = vi.fn(async () => { current = null; return true; });
const subscribe = vi.fn(async () => {
  current = { endpoint: "https://fcm.googleapis.com/fcm/send/1", options: { applicationServerKey: null },
    toJSON: () => ({ keys: { p256dh: "p", auth: "a" } }), unsubscribe };
  return current;
});
const show = () => render(createElement(PushNotificationsCard, { available: true, api: v1Push }));

beforeEach(() => {
  vi.clearAllMocks(); current = null; permission.value = "default"; window.localStorage.clear(); window.sessionStorage.clear();
  vi.stubGlobal("fetch", fetchMock); vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("Notification", {
    get permission() { return permission.value; },
    requestPermission: async () => { permission.value = "granted"; return "granted"; },
  });
  const registration = { pushManager: { getSubscription: async () => current, subscribe } };
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {
    register: async () => registration, ready: Promise.resolve(registration), getRegistration: async () => registration,
  } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("turns on, stays off after being turned off, and turns on again", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Включить уведомления" }));
  await screen.findByText("Уведомления включены на этом устройстве");
  expect(calls("save")).toEqual([{ endpoint: "https://fcm.googleapis.com/fcm/send/1", p256dh: "p", auth: "a" }]);
  fireEvent.click(screen.getByRole("button", { name: "Отключить на этом устройстве" }));
  await screen.findByRole("button", { name: "Включить уведомления" });
  expect(calls("remove")).toEqual([{ endpoint: "https://fcm.googleapis.com/fcm/send/1" }]);
  cleanup(); show();
  fireEvent.click(await screen.findByRole("button", { name: "Включить уведомления" }));
  await screen.findByText("Уведомления включены на этом устройстве");
  expect(subscribe).toHaveBeenCalledTimes(2);
});

it("registers a moved device with the new session on every visit, without a click", async () => {
  permission.value = "granted"; await subscribe();
  for (const visit of [1, 2]) {
    show();
    await screen.findByText("Уведомления включены на этом устройстве");
    expect(calls("save")).toHaveLength(visit);
    cleanup();
  }
  expect(subscribe).toHaveBeenCalledTimes(1);
});

it("releases the device on sign-out, and a new sign-in restores it", async () => {
  permission.value = "granted"; await subscribe();
  await releaseDevicePush(v1Push.remove);
  expect(calls("remove")).toHaveLength(1);
  expect(current).toBeNull();
  show();
  await waitFor(() => expect(calls("save")).toHaveLength(1));
});
