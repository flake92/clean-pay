"use client";

import { useEffect, useRef, useState } from "react";

import { safeRedirectPath } from "@/shared/auth/redirect-policy";
import type { OAuthProvider } from "@/shared/auth/oauth-providers";
import { FormMessage } from "./v1-message";
import { postSignIn } from "./v1-sign-in-request";

export const oauthRedirectKey = "clean-pay:oauth-redirect";

/** Where the customer was going before the provider's page; the storage may be closed to us. */
function takeRedirect() {
  try {
    const wanted = window.sessionStorage.getItem(oauthRedirectKey);
    window.sessionStorage.removeItem(oauthRedirectKey);
    return safeRedirectPath(wanted ?? undefined) ?? "/cabinet";
  } catch { return "/cabinet"; }
}

export function V1OAuthReturn({ provider }: { provider: OAuthProvider }) {
  const [error, setError] = useState("");
  const sent = useRef(false);
  useEffect(() => {
    // The code works once, and development mode runs effects twice.
    if (sent.current) return;
    sent.current = true;
    const query = new URLSearchParams(window.location.search);
    const code = query.get("code"), state = query.get("state");
    window.history.replaceState(null, "", window.location.pathname);
    void (async () => {
      if (!code || !state) return setError("Вход отменён.");
      const { status } = await postSignIn(`/auth/v1/oauth/${provider}/callback`, { code, state });
      if (status === 204) window.location.replace(takeRedirect());
      else setError(status === 429 ? "Слишком много попыток. Подождите несколько минут." : "Не удалось войти. Попробуйте ещё раз.");
    })();
  }, [provider]);
  return (
    <div className="flex flex-column gap-3">
      {error ? <><FormMessage text={error} /><a className="p-button justify-content-center no-underline" href="/login">Вернуться ко входу</a></>
        : <p className="m-0" role="status">Подождите несколько секунд…</p>}
    </div>
  );
}
