"use client";

import { useEffect, useRef, useState } from "react";

import {
  loadPushSetupAction,
  removePushSubscriptionAction,
  savePushSubscriptionAction,
} from "@/app/actions/notifications";
import {
  applicationServerKey,
  pushCardStatus,
  sameServerKey,
  type PushEnvironment,
} from "@/frontend/components/push-notifications-state";
import {
  isAppleMobilePlatform,
  isStandaloneInstallMode,
} from "@/frontend/lib/install-app-transitions";

type PushPayload = { endpoint: string; p256dh: string; auth: string; userAgent: string };
export type PushApi = {
  setup(): Promise<{ status: "ready"; publicKey: string } | { status: "unavailable" }>;
  save(input: PushPayload): Promise<{ ok: boolean; message: string }>;
  remove(endpoint: string): Promise<unknown>;
  registerOnEveryVisit?: boolean;
};
const forkPush: PushApi = {
  setup: loadPushSetupAction, save: savePushSubscriptionAction, remove: removePushSubscriptionAction,
};

const SETUP_CACHE_MS = 10 * 60 * 1000;
const SYNC_KEY_PREFIX = "clean-pay:push-synced:";
// The browser keeps its permission, so only this mark tells "turned off" from "lost".
const TURNED_OFF_KEY = "clean-pay:push-off";
let cachedSetup: { at: number; api: PushApi; value: ReturnType<PushApi["setup"]> } | null = null;

function turnedOff() {
  try {
    return window.localStorage.getItem(TURNED_OFF_KEY) !== null;
  } catch {
    return false;
  }
}

function rememberTurnedOff(off: boolean) {
  try {
    if (off) window.localStorage.setItem(TURNED_OFF_KEY, "1");
    else window.localStorage.removeItem(TURNED_OFF_KEY);
  } catch {
    // Without storage the device is turned on again by the next visit.
  }
}

// The check runs on every page, so one answer serves a whole visit.
function pushSetup(api: PushApi) {
  if (!cachedSetup || cachedSetup.api !== api || Date.now() - cachedSetup.at > SETUP_CACHE_MS) {
    cachedSetup = { at: Date.now(), api, value: api.setup() };
  }
  return cachedSetup.value;
}

function syncedInThisTab(endpoint: string) {
  try {
    return window.sessionStorage.getItem(SYNC_KEY_PREFIX + endpoint) !== null;
  } catch {
    return false;
  }
}

function rememberSynced(endpoint: string) {
  try {
    window.sessionStorage.setItem(SYNC_KEY_PREFIX + endpoint, "1");
  } catch {
    // Without storage the next page repeats a harmless save.
  }
}

async function serviceWorkerRegistration() {
  await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
  return navigator.serviceWorker.ready;
}

function subscriptionPayload(subscription: PushSubscription) {
  const json = subscription.toJSON();
  return {
    endpoint: subscription.endpoint,
    p256dh: json.keys?.p256dh ?? "",
    auth: json.keys?.auth ?? "",
    userAgent: navigator.userAgent.slice(0, 256),
  };
}

export function usePushNotificationsController(serverAvailable: boolean, api: PushApi = forkPush) {
  const [env, setEnv] = useState<PushEnvironment>({
    serverAvailable,
    pushSupported: false,
    appleMobile: false,
    standalone: false,
    permission: null,
  });
  const [loaded, setLoaded] = useState(false);
  const [subscribed, setSubscribed] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; severity: "success" | "warn" } | null>(
    null,
  );
  const publicKey = useRef<string | null>(null);

  useEffect(() => {
    if (!serverAvailable) return;
    let cancelled = false;
    void (async () => {
      // Browser capabilities exist only on the client; read them after mount
      // so the server render and the first client render match.
      await Promise.resolve();
      if (cancelled) return;
      const pushSupported = "serviceWorker" in navigator
        && "PushManager" in window
        && "Notification" in window;
      const nextEnv: PushEnvironment = {
        serverAvailable,
        pushSupported,
        appleMobile: isAppleMobilePlatform(navigator.userAgent, navigator.maxTouchPoints),
        standalone: isStandaloneInstallMode(
          window.matchMedia("(display-mode: standalone)").matches,
          () => (navigator as Navigator & { standalone?: boolean }).standalone === true,
        ),
        permission: pushSupported ? Notification.permission : null,
      };
      setEnv(nextEnv);
      if (!pushSupported || nextEnv.permission === "denied") return;
      try {
        const setup = await pushSetup(api);
        if (cancelled) return;
        if (setup.status !== "ready") {
          setEnv((current) => ({ ...current, serverAvailable: false }));
          return;
        }
        publicKey.current = setup.publicKey;
        const registration = await serviceWorkerRegistration();
        let existing = await registration.pushManager.getSubscription();
        // A rotated VAPID key invalidates old subscriptions.
        if (existing && !sameServerKey(
          existing.options.applicationServerKey,
          applicationServerKey(setup.publicKey),
        )) {
          await existing.unsubscribe();
          existing = null;
        }
        if (Notification.permission === "granted" && (existing || !turnedOff())) {
          // Permission stays but the browser dropped the subscription (or the
          // key rotated): restore it without bothering the user.
          existing ??= await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: applicationServerKey(setup.publicKey) as BufferSource,
          });
          // Re-register once a visit: the server drops subscriptions that
          // expired or moved to another account on this device.
          if (api.registerOnEveryVisit || !syncedInThisTab(existing.endpoint)) {
            const saved = await api.save(subscriptionPayload(existing));
            if (saved.ok) rememberSynced(existing.endpoint);
          }
        }
        if (!cancelled) setSubscribed(Boolean(existing));
      } catch {
        if (!cancelled) setSubscribed(false);
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [serverAvailable, api]);

  async function enable() {
    if (pending || !publicKey.current) return;
    setPending(true);
    setMessage(null);
    try {
      // Must run inside the click handler: iOS rejects permission requests
      // that do not come from a user gesture.
      const permission = await Notification.requestPermission();
      setEnv((current) => ({ ...current, permission }));
      if (permission !== "granted") {
        setMessage({
          text: "Разрешение не выдано. Включить уведомления можно в настройках браузера или телефона.",
          severity: "warn",
        });
        return;
      }
      const registration = await serviceWorkerRegistration();
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKey(publicKey.current) as BufferSource,
      });
      const result = await api.save(subscriptionPayload(subscription));
      if (!result.ok) {
        await subscription.unsubscribe().catch(() => undefined);
        setMessage({ text: result.message, severity: "warn" });
        return;
      }
      rememberTurnedOff(false);
      setSubscribed(true);
      setMessage({ text: result.message, severity: "success" });
    } catch {
      setMessage({
        text: "Не удалось включить уведомления на этом устройстве. Попробуйте ещё раз.",
        severity: "warn",
      });
    } finally {
      setPending(false);
    }
  }

  async function disable() {
    if (pending) return;
    setPending(true);
    setMessage(null);
    try {
      const registration = await serviceWorkerRegistration();
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        await api.remove(subscription.endpoint);
        await subscription.unsubscribe();
      }
      rememberTurnedOff(true);
      setSubscribed(false);
      setMessage({ text: "Уведомления на этом устройстве отключены.", severity: "success" });
    } catch {
      setMessage({ text: "Не удалось отключить уведомления. Попробуйте ещё раз.", severity: "warn" });
    } finally {
      setPending(false);
    }
  }

  return {
    status: pushCardStatus(env, { loaded, subscribed }),
    pending,
    message,
    enable,
    disable,
  };
}
