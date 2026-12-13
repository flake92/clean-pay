/** @vitest-environment jsdom */

import { createElement } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadContext: vi.fn(),
  verifyIdentity: vi.fn(),
  navigateTo: vi.fn(),
}));

vi.mock("@/app/actions/chatwoot", () => ({
  loadChatwootSupportContextAction: mocks.loadContext,
  verifyChatwootIdentityAction: mocks.verifyIdentity,
}));
vi.mock("@/frontend/lib/browser-navigation", () => ({
  navigateTo: mocks.navigateTo,
}));

import type { ChatwootWidgetConfig } from "@/application/models/chatwoot";
import { SupportChatSessionBoundary } from "@/frontend/components/chatwoot-session-context";
import { SupportChatRuntime as ChatwootWidget } from "@/frontend/components/chatwoot-widget";
import { SupportPanel } from "@/frontend/components/support-panel";
import {
  CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS,
  clearChatwootSupportContextCache,
  getChatwootPendingIdentityAttempt,
  resetChatwootSession,
} from "@/frontend/lib/chatwoot";

const config: ChatwootWidgetConfig = {
  baseUrl: "https://chat.example.com",
  identityFingerprint: "1111111111111111111111111111111111111111111111111111111111111111",
  websiteToken: "website_token_123456789",
  user: {
    identifier: "user-123",
    identifierHash: "signed-identifier",
    name: "Clean Pay User",
    email: "verified@example.com",
    customAttributes: { clean_pay_user_id: "user-123" },
  },
};

const context = {
  customAttributes: {
    subscription_plan: "Premium",
    payment_context_status: "ready",
  },
  managedLabels: [
    { name: "payment_problem" as const, enabled: true },
    { name: "subscription_expired" as const, enabled: false },
  ],
};

function chatwootApi() {
  return {
    baseUrl: config.baseUrl,
    websiteToken: config.websiteToken,
    hasLoaded: true,
    setUser: vi.fn(() => {
      document.cookie = "cw_conversation=authenticated; Path=/";
      document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
      queueMicrotask(() => {
        const frame = document.getElementById(
          "chatwoot_live_chat_widget",
        ) as HTMLIFrameElement | null;

        window.dispatchEvent(new MessageEvent("message", {
          origin: config.baseUrl,
          source: frame?.contentWindow ?? null,
          data: 'chatwoot-widget:{"event":"setAuthCookie","data":{"widgetAuthToken":"token"}}',
        }));
      });
    }),
    setLabel: vi.fn(),
    removeLabel: vi.fn(),
    toggle: vi.fn(),
    toggleBubbleVisibility: vi.fn(),
    reset: vi.fn(),
  };
}

describe("Chatwoot widget context lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearChatwootSupportContextCache();
    window.$chatwoot = chatwootApi();
    window.chatwootSDK = { run: vi.fn() };
    window.cleanPayChatwootAuthorized = undefined;
    window.cleanPayChatwootIdentity = undefined;
    window.cleanPayChatwootOwnership = undefined;
    window.cleanPayChatwootPendingIdentity = undefined;
    window.cleanPayChatwootFailedIdentity = undefined;
    window.onmessage = null;
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    document.cookie = "cw_conversation=; Path=/; Max-Age=0";
    document.cookie = `cw_user_${config.websiteToken}=; Path=/; Max-Age=0`;
    document.getElementById("chatwoot_live_chat_widget")?.remove();
    const frame = document.createElement("iframe");
    frame.id = "chatwoot_live_chat_widget";
    document.body.appendChild(frame);
    mocks.loadContext.mockResolvedValue(context);
    mocks.verifyIdentity.mockResolvedValue("confirmed");
  });

  afterEach(() => {
    cleanup();
    resetChatwootSession();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function flushWidgetEffects() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("opens the first support button after the trusted SDK cookie handshake", async () => {
    mocks.loadContext.mockResolvedValue(null);
    const api = chatwootApi();
    window.$chatwoot = api;

    expect(document.cookie).not.toContain("cw_conversation=");
    render(createElement(
      SupportChatSessionBoundary,
      { authenticated: true, chatwootConfig: config },
      createElement(SupportPanel, {
        support: {
          enabled: false,
          email: null,
          faqUrl: null,
          liveChatEnabled: true,
          telegramUsername: null,
        },
      }),
      createElement(ChatwootWidget, { config }),
    ));

    expect(screen.getByText(/Подключаем чат поддержки/i)).toBeTruthy();
    const button = await screen.findByRole("button", {
      name: /Открыть чат поддержки/i,
    });

    expect(api.setUser).toHaveBeenCalledOnce();
    expect(document.cookie).toContain("cw_conversation=authenticated");
    expect(document.cookie).toContain(`cw_user_${config.websiteToken}=identified`);
    fireEvent.click(button);
    expect(api.toggle).toHaveBeenCalledWith("open");
  });

  it("opens a queued support action after a cold SDK start and server-confirmed identity", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    mocks.verifyIdentity.mockResolvedValue("confirmed");
    delete window.$chatwoot;
    document.getElementById("chatwoot_live_chat_widget")?.remove();

    const api = chatwootApi();
    api.hasLoaded = false;
    api.setUser.mockImplementation(() => {
      document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
    });
    const run = vi.fn(({ baseUrl, websiteToken }: {
      baseUrl: string;
      websiteToken: string;
    }) => {
      const frame = document.createElement("iframe");
      frame.id = "chatwoot_live_chat_widget";
      frame.src = `${baseUrl}/widget?website_token=${websiteToken}`;
      document.body.appendChild(frame);
      window.$chatwoot = api;
    });
    window.chatwootSDK = { run };

    expect(document.cookie).not.toContain("cw_conversation=");
    expect(document.cookie).not.toContain(`cw_user_${config.websiteToken}=`);

    render(createElement(
      SupportChatSessionBoundary,
      { authenticated: true, chatwootConfig: config },
      createElement(SupportPanel, {
        support: {
          enabled: false,
          email: null,
          faqUrl: null,
          liveChatEnabled: true,
          telegramUsername: null,
        },
      }),
      createElement(ChatwootWidget, { config }),
    ));
    await flushWidgetEffects();

    expect(run).toHaveBeenCalledWith({
      baseUrl: config.baseUrl,
      websiteToken: config.websiteToken,
    });
    expect(window.$chatwoot).toBe(api);
    expect(api.hasLoaded).toBe(false);
    expect(api.setUser).not.toHaveBeenCalled();

    const connectingButton = screen.getByRole("button", {
      name: /Подключаем чат поддержки/i,
    });
    fireEvent.click(connectingButton);
    expect(screen.getByRole("button", {
      name: /Чат откроется после подключения/i,
    })).toBeTruthy();
    expect(api.toggle).not.toHaveBeenCalledWith("open");

    const frame = document.getElementById(
      "chatwoot_live_chat_widget",
    ) as HTMLIFrameElement;
    act(() => {
      // The real SDK establishes its conversation cookie during the iframe
      // loaded handshake, before setUser() creates the identity cookie.
      document.cookie = "cw_conversation=authenticated; Path=/";
      window.dispatchEvent(new MessageEvent("message", {
        origin: config.baseUrl,
        source: frame.contentWindow,
        data: 'chatwoot-widget:{"event":"loaded"}',
      }));
      api.hasLoaded = true;
      window.dispatchEvent(new CustomEvent("chatwoot:ready"));
    });
    await flushWidgetEffects();

    expect(api.setUser).toHaveBeenCalledOnce();
    expect(document.cookie).toContain(`cw_user_${config.websiteToken}=identified`);
    expect(document.cookie).toContain("cw_conversation=authenticated");
    expect(mocks.verifyIdentity).not.toHaveBeenCalled();
    expect(api.toggle).not.toHaveBeenCalledWith("open");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });

    expect(mocks.verifyIdentity).toHaveBeenCalledOnce();
    expect(mocks.verifyIdentity).toHaveBeenCalledWith(config.user.identifier);
    expect(screen.getByRole("button", {
      name: /Открыть чат поддержки/i,
    }).getAttribute("data-state")).toBe("ready");
    expect(api.toggle).toHaveBeenCalledTimes(1);
    expect(api.toggle).toHaveBeenCalledWith("open");
  });

  it("keeps a queued cold-start support action closed when identity is rejected", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    mocks.verifyIdentity.mockResolvedValue("rejected");
    delete window.$chatwoot;
    document.getElementById("chatwoot_live_chat_widget")?.remove();

    const api = chatwootApi();
    api.hasLoaded = false;
    api.setUser.mockImplementation(() => {
      document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
    });
    window.chatwootSDK = {
      run: vi.fn(({ baseUrl, websiteToken }) => {
        const frame = document.createElement("iframe");
        frame.id = "chatwoot_live_chat_widget";
        frame.src = `${baseUrl}/widget?website_token=${websiteToken}`;
        document.body.appendChild(frame);
        window.$chatwoot = api;
      }),
    };

    expect(document.cookie).not.toContain("cw_conversation=");
    expect(document.cookie).not.toContain(`cw_user_${config.websiteToken}=`);

    render(createElement(
      SupportChatSessionBoundary,
      { authenticated: true, chatwootConfig: config },
      createElement(SupportPanel, {
        support: {
          enabled: false,
          email: null,
          faqUrl: null,
          liveChatEnabled: true,
          telegramUsername: null,
        },
      }),
      createElement(ChatwootWidget, { config }),
    ));
    await flushWidgetEffects();

    fireEvent.click(screen.getByRole("button", {
      name: /Подключаем чат поддержки/i,
    }));

    const frame = document.getElementById(
      "chatwoot_live_chat_widget",
    ) as HTMLIFrameElement;
    act(() => {
      document.cookie = "cw_conversation=authenticated; Path=/";
      window.dispatchEvent(new MessageEvent("message", {
        origin: config.baseUrl,
        source: frame.contentWindow,
        data: 'chatwoot-widget:{"event":"loaded"}',
      }));
      api.hasLoaded = true;
      window.dispatchEvent(new CustomEvent("chatwoot:ready"));
    });
    await flushWidgetEffects();

    expect(api.setUser).toHaveBeenCalledOnce();
    expect(api.setUser).toHaveBeenCalledWith(
      config.user.identifier,
      expect.objectContaining({
        identifier_hash: config.user.identifierHash,
      }),
    );
    expect(document.cookie).toContain(`cw_user_${config.websiteToken}=identified`);
    expect(document.cookie).toContain("cw_conversation=authenticated");
    expect(api.toggle).not.toHaveBeenCalledWith("open");

    act(() => window.dispatchEvent(new CustomEvent("chatwoot:error")));

    await act(async () => {
      // The initial 750 ms probe is already scheduled when the uncorrelated
      // SDK error arrives, so the controller deliberately keeps that bounded
      // probe instead of creating a duplicate zero-delay request.
      await vi.advanceTimersByTimeAsync(750);
    });

    expect(mocks.verifyIdentity).toHaveBeenCalledOnce();
    expect(mocks.verifyIdentity).toHaveBeenCalledWith(config.user.identifier);
    expect(screen.getByText(/Чат временно недоступен/i)).toBeTruthy();
    expect(api.toggle).not.toHaveBeenCalledWith("open");
    expect(document.cookie).not.toContain(`cw_user_${config.websiteToken}=`);
  });

  it("keeps the official launcher hidden after verified identity setup", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    const api = chatwootApi();
    api.setUser.mockImplementation(() => {
      document.cookie = "cw_conversation=authenticated; Path=/";
      document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
    });
    window.$chatwoot = api;

    const view = render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    expect(view.container.firstChild).toBeNull();
    expect(api.toggleBubbleVisibility).not.toHaveBeenCalledWith("show");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });

    expect(mocks.verifyIdentity).toHaveBeenCalledWith("user-123");
    expect(api.toggleBubbleVisibility).toHaveBeenCalledWith("hide");
  });

  it("keeps verification alive after an early SDK error without exposing the launcher", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    mocks.verifyIdentity
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce("confirmed");
    const api = chatwootApi();
    api.setUser.mockImplementation(() => {
      document.cookie = "cw_conversation=authenticated; Path=/";
      document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
    });
    window.$chatwoot = api;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    act(() => window.dispatchEvent(new CustomEvent("chatwoot:error")));

    expect(getChatwootPendingIdentityAttempt()).toMatchObject({ phase: "sent" });
    expect(api.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(mocks.verifyIdentity).toHaveBeenCalledTimes(1);
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({ phase: "sent" });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(mocks.verifyIdentity).toHaveBeenCalledTimes(2);
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "ownership_confirmed",
    });
    expect(api.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");
  });

  it("reapplies managed labels after Chatwoot creates a conversation", async () => {
    render(createElement(ChatwootWidget, { config }));

    await waitFor(() => expect(window.$chatwoot?.setLabel).toHaveBeenCalled());
    vi.mocked(window.$chatwoot!.setLabel!).mockClear();
    vi.mocked(window.$chatwoot!.removeLabel!).mockClear();

    await act(async () => {
      window.dispatchEvent(new CustomEvent("chatwoot:on-message"));
    });

    await waitFor(() => {
      expect(window.$chatwoot?.setLabel).toHaveBeenCalledWith("payment_problem");
      expect(window.$chatwoot?.removeLabel).toHaveBeenCalledWith("subscription_expired");
    });
  });

  it("refreshes context on open after the one-minute cache expires", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    render(createElement(ChatwootWidget, { config }));

    await waitFor(() => expect(mocks.loadContext).toHaveBeenCalledTimes(1));
    now.mockReturnValue(62_000);

    act(() => window.dispatchEvent(new CustomEvent("chatwoot:opened")));

    await waitFor(() => expect(mocks.loadContext).toHaveBeenCalledTimes(2));
  });

  it("does not remove labels from an expired snapshot while refresh is failing", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    mocks.loadContext.mockResolvedValue({
      ...context,
      managedLabels: [{ name: "payment_problem", enabled: false }],
    });
    render(createElement(ChatwootWidget, { config }));

    await waitFor(() => expect(window.$chatwoot?.removeLabel).toHaveBeenCalled());
    vi.mocked(window.$chatwoot!.removeLabel!).mockClear();
    mocks.loadContext.mockRejectedValueOnce(new Error("offline"));
    now.mockReturnValue(62_000);

    act(() => window.dispatchEvent(new CustomEvent("chatwoot:opened")));
    await waitFor(() => expect(mocks.loadContext).toHaveBeenCalledTimes(2));

    expect(window.$chatwoot?.removeLabel).not.toHaveBeenCalled();
  });

  it("recreates the iframe once, ignores the stale frame, and then fails closed", async () => {
    vi.useFakeTimers();
    mocks.verifyIdentity.mockResolvedValue("pending");
    const api = chatwootApi();
    api.setUser.mockImplementation(() => undefined);
    window.$chatwoot = api;
    const firstFrame = document.getElementById(
      "chatwoot_live_chat_widget",
    ) as HTMLIFrameElement;
    const firstFrameWindow = firstFrame.contentWindow;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();

    expect(api.setUser).toHaveBeenCalledTimes(1);
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "sent",
      retryCount: 0,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS);
    });

    const replacementFrame = document.getElementById(
      "chatwoot_live_chat_widget",
    ) as HTMLIFrameElement;
    expect(replacementFrame).not.toBe(firstFrame);
    expect(api.setUser).toHaveBeenCalledTimes(1);
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "waiting_for_frame",
      retryCount: 1,
    });

    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: config.baseUrl,
        source: firstFrameWindow,
        data: 'chatwoot-widget:{"event":"setAuthCookie","data":{"widgetAuthToken":"stale"}}',
      }));
      await Promise.resolve();
    });
    expect(getChatwootPendingIdentityAttempt()?.phase).toBe("waiting_for_frame");
    expect(api.setUser).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: config.baseUrl,
        source: replacementFrame.contentWindow,
        data: 'chatwoot-widget:{"event":"loaded"}',
      }));
      await Promise.resolve();
    });
    expect(api.setUser).toHaveBeenCalledTimes(2);
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "sent",
      retryCount: 1,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS);
    });
    expect(getChatwootPendingIdentityAttempt()).toBeUndefined();
    expect(api.setUser).toHaveBeenCalledTimes(2);
    expect(api.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");

    act(() => {
      window.dispatchEvent(new CustomEvent("chatwoot:error"));
      window.dispatchEvent(new CustomEvent("chatwoot:ready"));
      window.dispatchEvent(new CustomEvent("chatwoot:opened"));
      window.dispatchEvent(new CustomEvent("chatwoot:on-message"));
    });
    await flushWidgetEffects();
    expect(api.setUser).toHaveBeenCalledTimes(2);
  });

  it("blocks Chatwoot-prefixed messages with the wrong origin from the SDK", async () => {
    mocks.verifyIdentity.mockResolvedValue("pending");
    const api = chatwootApi();
    api.setUser.mockImplementation(() => undefined);
    window.$chatwoot = api;
    const frame = document.getElementById(
      "chatwoot_live_chat_widget",
    ) as HTMLIFrameElement;
    const permissiveSdkHandler = vi.fn();

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    window.onmessage = permissiveSdkHandler;

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://attacker.example",
        source: frame.contentWindow,
        data: 'chatwoot-widget:{"event":"setAuthCookie","data":{"widgetAuthToken":"attacker"}}',
      }));
    });

    expect(permissiveSdkHandler).not.toHaveBeenCalled();
    expect(getChatwootPendingIdentityAttempt()).toBeDefined();
  });

  it("cancels the pending timeout after a valid identity confirmation", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    mocks.verifyIdentity.mockResolvedValue("pending");
    const api = chatwootApi();
    api.setUser.mockImplementation(() => undefined);
    window.$chatwoot = api;
    const frame = document.getElementById(
      "chatwoot_live_chat_widget",
    ) as HTMLIFrameElement;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    document.cookie = "cw_conversation=authenticated; Path=/";
    document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
    mocks.verifyIdentity.mockResolvedValue("confirmed");

    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: config.baseUrl,
        source: frame.contentWindow,
        data: 'chatwoot-widget:{"event":"setAuthCookie","data":{"widgetAuthToken":"token"}}',
      }));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS * 2);
    });

    expect(getChatwootPendingIdentityAttempt()).toBeUndefined();
    expect(api.setUser).toHaveBeenCalledTimes(1);
    expect(document.getElementById("chatwoot_live_chat_widget")).toBe(frame);
    expect(mocks.verifyIdentity).not.toHaveBeenCalled();
  });

  it("supports Chatwoot success without a setAuthCookie message", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    const api = chatwootApi();
    api.setUser.mockImplementation(() => {
      // Chatwoot 4.16 returns a successful contact response without a new
      // widget_auth_token when the current contact does not need rotation.
      document.cookie = "cw_conversation=authenticated; Path=/";
      document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
    });
    window.$chatwoot = api;
    const frame = document.getElementById("chatwoot_live_chat_widget");

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });

    expect(mocks.verifyIdentity).toHaveBeenCalledWith("user-123");
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "ownership_confirmed",
    });
    expect(window.localStorage.length).toBe(1);
    expect(api.setUser).toHaveBeenCalledTimes(1);
    expect(api.toggleBubbleVisibility).toHaveBeenCalledWith("hide");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS * 2);
    });
    expect(document.getElementById("chatwoot_live_chat_widget")).toBe(frame);
    expect(api.setUser).toHaveBeenCalledTimes(1);
  });

  it("replaces a stale conversation once and re-identifies the current user", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    mocks.verifyIdentity
      .mockResolvedValueOnce("reset_required")
      .mockResolvedValueOnce("reset_required");
    const api = chatwootApi();
    api.setUser.mockImplementation(() => {
      document.cookie = "cw_conversation=stale; Path=/";
      document.cookie = `cw_user_${config.websiteToken}=stale; Path=/`;
    });
    window.$chatwoot = api;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });

    expect(mocks.verifyIdentity).toHaveBeenCalledTimes(1);
    expect(api.reset).toHaveBeenCalledOnce();
    expect(document.cookie).not.toContain("cw_conversation=");
    expect(document.cookie).not.toContain(`cw_user_${config.websiteToken}=`);
    expect(window.cleanPayChatwootAuthorized).toBe(true);

    await act(async () => {
      api.hasLoaded = true;
      window.dispatchEvent(new CustomEvent("chatwoot:ready"));
      await Promise.resolve();
    });
    expect(api.setUser).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(mocks.verifyIdentity).toHaveBeenCalledTimes(2);
    expect(api.reset).toHaveBeenCalledOnce();
    expect(api.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");
  });

  it("restores a verified ownership-only support action after the page reloads", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    const firstApi = chatwootApi();
    firstApi.setUser.mockImplementation(() => {
      document.cookie = "cw_conversation=authenticated; Path=/";
      document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
    });
    window.$chatwoot = firstApi;
    const firstView = render(createElement(ChatwootWidget, { config }));

    await flushWidgetEffects();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });

    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "ownership_confirmed",
    });
    expect(window.localStorage.length).toBe(1);

    act(() => window.dispatchEvent(new CustomEvent("chatwoot:error")));
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "ownership_confirmed",
    });
    expect(firstApi.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");
    expect(window.localStorage.length).toBe(1);

    firstView.unmount();
    // A hard reload discards the in-memory latch. The persisted value contains
    // only fingerprints and is accepted solely for the same signed core and
    // exact current conversation.
    window.cleanPayChatwootAuthorized = undefined;
    window.cleanPayChatwootIdentity = undefined;
    window.cleanPayChatwootOwnership = undefined;
    window.cleanPayChatwootPendingIdentity = undefined;
    window.cleanPayChatwootFailedIdentity = undefined;
    const secondApi = chatwootApi();
    secondApi.setUser.mockImplementation(() => undefined);
    window.$chatwoot = secondApi;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();

    expect(secondApi.setUser).not.toHaveBeenCalled();
    expect(secondApi.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");
  });

  it("retires ownership-confirmed A before B so a late A error cannot fail B", async () => {
    vi.useFakeTimers();
    let resolveContext!: (value: typeof context) => void;
    mocks.loadContext.mockReturnValue(new Promise((resolve) => {
      resolveContext = resolve;
    }));
    const api = chatwootApi();
    api.setUser.mockImplementation(() => {
      document.cookie = "cw_conversation=authenticated; Path=/";
      document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
    });
    window.$chatwoot = api;
    const firstFrame = document.getElementById(
      "chatwoot_live_chat_widget",
    ) as HTMLIFrameElement;
    const firstFrameWindow = firstFrame.contentWindow;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "ownership_confirmed",
    });
    expect(api.setUser).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveContext(context);
      await Promise.resolve();
      await Promise.resolve();
    });
    const replacementFrame = document.getElementById(
      "chatwoot_live_chat_widget",
    ) as HTMLIFrameElement;
    expect(replacementFrame).not.toBe(firstFrame);
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "waiting_for_frame",
    });
    expect(api.setUser).toHaveBeenCalledTimes(1);

    // The SDK accepts stale frames, but only error messages emit chatwoot:error.
    const permissiveSdkHandler = vi.fn((event: MessageEvent) => {
      if (typeof event.data === "string" && event.data.includes('"event":"error"')) {
        window.dispatchEvent(new CustomEvent("chatwoot:error"));
      }
    });
    window.onmessage = permissiveSdkHandler;
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: config.baseUrl,
        source: firstFrameWindow,
        data: 'chatwoot-widget:{"event":"error","errorType":"SET_USER_ERROR"}',
      }));
    });
    expect(permissiveSdkHandler).not.toHaveBeenCalled();
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({
      phase: "waiting_for_frame",
    });

    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: config.baseUrl,
        source: replacementFrame.contentWindow,
        data: 'chatwoot-widget:{"event":"loaded"}',
      }));
      vi.runAllTicks();
      await Promise.resolve();
    });
    expect(api.setUser).toHaveBeenCalledTimes(2);
    expect(api.setUser).toHaveBeenLastCalledWith(
      "user-123",
      expect.objectContaining({
        custom_attributes: {
          ...config.user.customAttributes,
          ...context.customAttributes,
        },
      }),
    );

    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: config.baseUrl,
        source: replacementFrame.contentWindow,
        data: 'chatwoot-widget:{"event":"setAuthCookie","data":{"widgetAuthToken":"B"}}',
      }));
      vi.runAllTicks();
      await Promise.resolve();
    });
    expect(getChatwootPendingIdentityAttempt()).toBeUndefined();
    expect(window.localStorage.length).toBe(1);
    expect(api.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");
  });

  it("requests one session refresh and stops probing when access refresh is required", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    mocks.verifyIdentity.mockResolvedValue("refresh_required");
    window.history.replaceState({}, "", "/cabinet?tab=payments");
    const api = chatwootApi();
    api.setUser.mockImplementation(() => undefined);
    window.$chatwoot = api;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });

    expect(mocks.navigateTo).toHaveBeenCalledWith(
      "/auth/session/refresh?return_to=%2Fcabinet%3Ftab%3Dpayments",
    );
    expect(mocks.navigateTo).toHaveBeenCalledTimes(1);
    expect(mocks.verifyIdentity).toHaveBeenCalledTimes(1);
    expect(window.cleanPayChatwootFailedIdentity).toBeUndefined();

    act(() => {
      window.dispatchEvent(new CustomEvent("chatwoot:ready"));
      window.dispatchEvent(new CustomEvent("chatwoot:opened"));
      window.dispatchEvent(new CustomEvent("chatwoot:error"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS * 2);
    });
    expect(mocks.navigateTo).toHaveBeenCalledTimes(1);
    expect(mocks.verifyIdentity).toHaveBeenCalledTimes(1);
    expect(api.setUser).toHaveBeenCalledTimes(1);
    expect(window.cleanPayChatwootFailedIdentity).toBeUndefined();
  });

  it("keeps the official launcher hidden after a late metadata error", async () => {
    vi.useFakeTimers();
    mocks.loadContext.mockResolvedValue(null);
    const api = chatwootApi();
    api.setUser.mockImplementation(() => {
      document.cookie = "cw_conversation=authenticated; Path=/";
      document.cookie = `cw_user_${config.websiteToken}=identified; Path=/`;
    });
    window.$chatwoot = api;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(api.toggleBubbleVisibility).toHaveBeenCalledWith("hide");

    act(() => window.dispatchEvent(new CustomEvent("chatwoot:error")));
    expect(api.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");

    act(() => {
      window.dispatchEvent(new CustomEvent("chatwoot:ready"));
      window.dispatchEvent(new CustomEvent("chatwoot:opened"));
      window.dispatchEvent(new CustomEvent("chatwoot:closed"));
    });
    await flushWidgetEffects();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS * 2);
    });
    expect(api.setUser).toHaveBeenCalledTimes(1);
    expect(api.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");
  });

  it("publishes a failed state when the support SDK cannot load", async () => {
    delete window.chatwootSDK;
    delete window.$chatwoot;

    render(createElement(ChatwootWidget, { config }));

    const script = await waitFor(() => {
      const candidate = document.getElementById("clean-pay-chatwoot-sdk");
      expect(candidate).toBeInstanceOf(HTMLScriptElement);
      return candidate as HTMLScriptElement;
    });

    act(() => script.dispatchEvent(new Event("error")));

    await waitFor(() => {
      expect(window.cleanPayChatwootFailedIdentity).toEqual({
        core: expect.any(String),
        customAttributes: expect.any(String),
      });
    });
    expect(document.getElementById("clean-pay-chatwoot-sdk")).toBeNull();
  });

  it.each([
    ["base URL", { baseUrl: "https://stale-chat.example.com" }],
    ["website token", { websiteToken: "stale_website_token_123456789" }],
  ])(
    "never identifies through a runtime with a mismatched %s",
    async (_label, runtimeOverride) => {
      let resolveContext: ((value: typeof context) => void) | undefined;
      mocks.loadContext.mockReturnValue(new Promise((resolve) => {
        resolveContext = resolve;
      }));
      const api = Object.assign(chatwootApi(), runtimeOverride);
      window.$chatwoot = api;

      render(createElement(ChatwootWidget, { config }));
      await flushWidgetEffects();

      expect(api.setUser).not.toHaveBeenCalled();
      expect(window.cleanPayChatwootFailedIdentity).toEqual({
        core: expect.any(String),
        customAttributes: expect.any(String),
      });

      await act(async () => {
        resolveContext?.(context);
        await Promise.resolve();
        window.dispatchEvent(new CustomEvent("chatwoot:ready"));
        await Promise.resolve();
      });

      expect(api.setUser).not.toHaveBeenCalled();
    },
  );

  it("restarts a matching stalled runtime once and continues after it becomes ready", async () => {
    vi.useFakeTimers();
    const api = chatwootApi();
    api.hasLoaded = false;
    window.$chatwoot = api;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    expect(api.setUser).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS);
    });
    expect(api.reset).toHaveBeenCalledOnce();
    expect(window.cleanPayChatwootAuthorized).toBe(true);

    api.hasLoaded = true;
    await act(async () => {
      window.dispatchEvent(new CustomEvent("chatwoot:ready"));
      await Promise.resolve();
    });
    expect(api.setUser).toHaveBeenCalledOnce();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS * 2);
    });
    expect(api.reset).toHaveBeenCalledOnce();
    expect(window.cleanPayChatwootFailedIdentity).toBeUndefined();
  });

  it("fails closed after one bounded restart of a runtime that never becomes ready", async () => {
    vi.useFakeTimers();
    const api = chatwootApi();
    api.hasLoaded = false;
    window.$chatwoot = api;

    render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS);
    });
    expect(api.reset).toHaveBeenCalledOnce();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS);
    });
    expect(api.reset).toHaveBeenCalledOnce();
    expect(window.cleanPayChatwootFailedIdentity).toEqual({
      core: expect.any(String),
      customAttributes: expect.any(String),
    });
    expect(api.toggleBubbleVisibility).toHaveBeenLastCalledWith("hide");
  });

  it("cancels the component timer on unmount without launching a background retry", async () => {
    vi.useFakeTimers();
    mocks.verifyIdentity.mockResolvedValue("pending");
    const api = chatwootApi();
    api.setUser.mockImplementation(() => undefined);
    window.$chatwoot = api;
    const frame = document.getElementById("chatwoot_live_chat_widget");
    const view = render(createElement(ChatwootWidget, { config }));
    await flushWidgetEffects();

    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHATWOOT_IDENTITY_ATTEMPT_TIMEOUT_MS * 2);
    });

    expect(api.setUser).toHaveBeenCalledTimes(1);
    expect(document.getElementById("chatwoot_live_chat_widget")).toBe(frame);
    expect(getChatwootPendingIdentityAttempt()).toMatchObject({ retryCount: 0 });
  });
});
