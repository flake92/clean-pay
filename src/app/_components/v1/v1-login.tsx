"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { Button, InputText } from "@/frontend/components/sakai/form-foundation";
import { TurnstileWidget, type TurnstileHandle } from "@/frontend/components/turnstile-widget";
import { oauthAuthorizeUrls, oauthProviderNames, type OAuthProvider } from "@/shared/auth/oauth-providers";
import { FormMessage } from "./v1-message";
import { oauthRedirectKey } from "./v1-oauth-return";
import { postSignIn } from "./v1-sign-in-request";

/** Telegram opens a Mini App with its signed data in the address fragment. */
function miniAppData() {
  const data = new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppData");
  return data && data.length <= 4096 ? data : null;
}

export function V1Login({ redirectTo, email: emailEnabled, telegram, oauth = [], turnstileSiteKey }: {
  redirectTo: string; email: boolean; telegram: boolean; oauth?: OAuthProvider[]; turnstileSiteKey?: string;
}) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [bot, setBot] = useState<{ url: string; until: number } | null>(null);
  const [captcha, setCaptcha] = useState<string | null>(null);
  const challenge = useRef<TurnstileHandle | null>(null);
  const ready = useCallback((handle: TurnstileHandle) => { challenge.current = handle; }, []);
  const enter = useCallback(() => window.location.assign(redirectTo), [redirectTo]);

  useEffect(() => {
    const data = miniAppData();
    if (!data) return;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    void postSignIn("/auth/v1/telegram/miniapp", { init_data: data }).then(result => {
      if (result.status === 204) enter();
      else setError("Не удалось войти через Telegram. Войдите другим способом.");
    });
  }, [enter]);

  useEffect(() => {
    if (!bot) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const { status } = await postSignIn("/auth/v1/telegram/check", {});
      if (stopped) return;
      if (status === 204) return enter();
      if (status === 401 || Date.now() > bot.until) {
        setBot(null);
        setError("Вход не подтверждён. Попробуйте ещё раз.");
        return;
      }
      timer = setTimeout(check, 2500);
    };
    timer = setTimeout(check, 2500);
    return () => { stopped = true; clearTimeout(timer); };
  }, [bot, enter]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    if (!sent) {
      const { status } = await postSignIn("/auth/v1/email/request-code", { email: email.trim(), ...(captcha ? { captchaToken: captcha } : {}) });
      if (turnstileSiteKey) { setCaptcha(null); challenge.current?.reset(); }
      if (status === 204) setSent(true);
      else setError(status === 429 ? "Новый код можно запросить через минуту." : "Не удалось отправить код. Проверьте адрес и повторите.");
    } else {
      const { status } = await postSignIn("/auth/v1/email/verify", { code });
      if (status === 204) return enter();
      setCode("");
      if (status === 422) setError("Код не подошёл. Проверьте цифры и введите ещё раз.");
      else if (status === 429) setError("Слишком много попыток. Подождите несколько минут.");
      else { setSent(false); setError("Не удалось подтвердить код. Запросите новый."); }
    }
    setBusy(false);
  }

  async function openBot() {
    if (busy) return;
    setBusy(true); setError("");
    const { status, body } = await postSignIn("/auth/v1/telegram/start", {});
    setBusy(false);
    if (status !== 200 || typeof body?.bot_url !== "string") {
      setError(status === 429 ? "Слишком много попыток. Подождите несколько минут." : "Вход через Telegram сейчас недоступен.");
      return;
    }
    setBot({ url: body.bot_url, until: Date.now() + Number(body.expires_in) * 1000 });
  }

  async function openProvider(provider: OAuthProvider) {
    if (busy) return;
    setBusy(true); setError("");
    const { status, body } = await postSignIn(`/auth/v1/oauth/${provider}/start`, {});
    if (status === 200 && typeof body?.url === "string" && body.url.startsWith(oauthAuthorizeUrls[provider] + "?")) {
      try { window.sessionStorage.setItem(oauthRedirectKey, redirectTo); } catch { /* the cabinet opens instead */ }
      window.location.assign(body.url);
      return;
    }
    setBusy(false);
    setError(status === 429 ? "Слишком много попыток. Подождите несколько минут."
      : `Вход через ${oauthProviderNames[provider]} сейчас недоступен.`);
  }

  // Telegram's own page needs no trip to the bot, so it replaces the bot's button.
  const viaBot = telegram && !oauth.includes("telegram");
  if (bot) {
    return (
      <div className="flex flex-column gap-3 text-center">
        <p className="m-0 line-height-3">Откройте бота и подтвердите вход. Эта страница продолжит сама.</p>
        <a className="p-button justify-content-center no-underline" href={bot.url} target="_blank" rel="noreferrer">Открыть Telegram</a>
        <Button type="button" text onClick={() => setBot(null)}>Отменить</Button>
      </div>
    );
  }
  return (
    <div className="flex flex-column gap-3">
      <FormMessage text={error} />
      {emailEnabled ? (
        <form className="flex flex-column gap-3" onSubmit={submit} aria-busy={busy}>
          <label className="flex flex-column gap-2">E-mail
            <InputText type="email" name="email" autoComplete="email" required maxLength={255} value={email}
              disabled={sent || busy} onChange={event => setEmail(event.currentTarget.value)} />
          </label>
          {sent ? (
            <label className="flex flex-column gap-2">Код из письма
              <InputText name="code" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required
                autoFocus value={code} disabled={busy} onChange={event => setCode(event.currentTarget.value)} />
            </label>
          ) : turnstileSiteKey ? (
            <TurnstileWidget action="native_email_code" siteKey={turnstileSiteKey} onToken={setCaptcha} onReady={ready} />
          ) : null}
          <Button type="submit" disabled={busy || Boolean(turnstileSiteKey && !sent && !captcha)}>
            {sent ? "Войти" : "Получить код"}
          </Button>
          {sent ? <Button type="button" text disabled={busy} onClick={() => { setSent(false); setCode(""); setError(""); }}>Изменить адрес</Button>
            : <small className="text-600 text-center">Пароль не нужен. Если аккаунта ещё нет, мы его создадим.</small>}
        </form>
      ) : null}
      {oauth.map(provider => (
        <Button key={provider} type="button" outlined={emailEnabled} disabled={busy} onClick={() => openProvider(provider)}>
          {"Войти через " + oauthProviderNames[provider]}
        </Button>
      ))}
      {viaBot ? <Button type="button" outlined={emailEnabled} disabled={busy} onClick={openBot}>Войти через Telegram</Button> : null}
      {!emailEnabled && !viaBot && oauth.length === 0 ? <p className="m-0">Вход временно недоступен. Попробуйте позже.</p> : null}
    </div>
  );
}
