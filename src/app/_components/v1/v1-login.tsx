"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { TurnstileWidget, type TurnstileHandle } from "@/frontend/components/turnstile-widget";
import { emailCodeCaptchaAction } from "@/shared/auth/email-code-captcha";
import { oauthAuthorizeUrls, oauthProviderNames, type OAuthProvider } from "@/shared/auth/oauth-providers";
import { oauthRedirectKey } from "./v1-oauth-return";
import { postSignIn } from "./v1-sign-in-request";
import { Btn, buttonClass, FormMessage, Icon } from "./v1-ui";

const providerIcons: Record<OAuthProvider, string> = { telegram: "telegram", google: "google", yandex: "id-card" };
const resendAfter = 60;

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
  const [wait, setWait] = useState(0);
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

  useEffect(() => {
    if (wait < 1) return;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    if (!sent) {
      const { status } = await postSignIn("/auth/v1/email/request-code", { email: email.trim(), ...(captcha ? { captchaToken: captcha } : {}) });
      if (turnstileSiteKey) { setCaptcha(null); challenge.current?.reset(); }
      if (status === 204) { setSent(true); setWait(resendAfter); }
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
      <div className="cab-stack">
        <p>Откройте бота и подтвердите вход. Эта страница продолжит сама.</p>
        <a className={buttonClass("primary")} href={bot.url} target="_blank" rel="noreferrer"><Icon name="telegram" />Открыть Telegram</a>
        <Btn tone="plain" onClick={() => setBot(null)}>Отменить</Btn>
      </div>
    );
  }
  const back = () => { setSent(false); setCode(""); setError(""); };
  if (sent) {
    return (
      <form className="cab-stack" onSubmit={submit} aria-busy={busy}>
        <p>Введите код из 6 цифр, который мы отправили на <strong>{email.trim()}</strong></p>
        <FormMessage text={error} />
        <label className="cab-field"><span className="cab-hidden">Код из письма</span>
          <input className="cab-code" name="code" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required
            autoFocus placeholder="000000" value={code} disabled={busy} onChange={event => setCode(event.currentTarget.value)} /></label>
        <Btn type="submit" tone="accent" busy={busy}>Войти</Btn>
        <p><small>Письма нет? Проверьте папку «Спам».{wait > 0 ? ` Новый код можно запросить через ${wait} с.` : ""}</small></p>
        <Btn tone="plain" disabled={busy} onClick={back}>{wait > 0 ? "Изменить адрес" : "Изменить адрес или запросить новый код"}</Btn>
      </form>
    );
  }
  return (
    <div className="cab-stack">
      <FormMessage text={error} />
      {oauth.map(provider => (
        <Btn key={provider} icon={providerIcons[provider]} disabled={busy} onClick={() => openProvider(provider)}>{"Войти через " + oauthProviderNames[provider]}</Btn>
      ))}
      {viaBot ? <Btn icon="telegram" disabled={busy} onClick={openBot}>Войти через Telegram</Btn> : null}
      {emailEnabled && (viaBot || oauth.length > 0) ? <div className="cab-or">или</div> : null}
      {emailEnabled ? (
        <form className="cab-stack" onSubmit={submit} aria-busy={busy}>
          <label className="cab-field"><span className="cab-hidden">E-mail</span>
            <input type="email" name="email" autoComplete="email" placeholder="Введите e-mail" required maxLength={255} value={email}
              disabled={busy} onChange={event => setEmail(event.currentTarget.value)} /></label>
          {turnstileSiteKey ? <TurnstileWidget action={emailCodeCaptchaAction} siteKey={turnstileSiteKey} onToken={setCaptcha} onReady={ready} /> : null}
          <Btn type="submit" tone="accent" busy={busy} disabled={Boolean(turnstileSiteKey && !captcha)}>Получить код</Btn>
          <p><small>Пароль не нужен. Если аккаунта ещё нет, мы его создадим.</small></p>
        </form>
      ) : null}
      {!emailEnabled && !viaBot && oauth.length === 0 ? <p>Вход временно недоступен. Попробуйте позже.</p> : null}
    </div>
  );
}
