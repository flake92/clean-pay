"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { Button, InputText } from "@/frontend/components/sakai/form-foundation";
import { TurnstileWidget, type TurnstileHandle } from "@/frontend/components/turnstile-widget";
import { FormMessage } from "./v1-message";

async function post(path: string, body: object) {
  try {
    const response = await fetch(path, { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    return { status: response.status, body: response.status === 200 ? await response.json() as Record<string, unknown> : null };
  } catch { return { status: 0, body: null }; }
}

/** Telegram opens a Mini App with its signed data in the address fragment. */
function miniAppData() {
  const data = new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppData");
  return data && data.length <= 4096 ? data : null;
}

export function V1Login({ redirectTo, email: emailEnabled, telegram, turnstileSiteKey }: {
  redirectTo: string; email: boolean; telegram: boolean; turnstileSiteKey?: string;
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
    void post("/auth/v1/telegram/miniapp", { init_data: data }).then(result => {
      if (result.status === 204) enter();
      else setError("Не удалось войти через Telegram. Войдите другим способом.");
    });
  }, [enter]);

  useEffect(() => {
    if (!bot) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const { status } = await post("/auth/v1/telegram/check", {});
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
      const { status } = await post("/auth/v1/email/request-code", { email: email.trim(), ...(captcha ? { captchaToken: captcha } : {}) });
      if (turnstileSiteKey) { setCaptcha(null); challenge.current?.reset(); }
      if (status === 204) setSent(true);
      else setError(status === 429 ? "Новый код можно запросить через минуту." : "Не удалось отправить код. Проверьте адрес и повторите.");
    } else {
      const { status } = await post("/auth/v1/email/verify", { code });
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
    const { status, body } = await post("/auth/v1/telegram/start", {});
    setBusy(false);
    if (status !== 200 || typeof body?.bot_url !== "string") {
      setError(status === 429 ? "Слишком много попыток. Подождите несколько минут." : "Вход через Telegram сейчас недоступен.");
      return;
    }
    setBot({ url: body.bot_url, until: Date.now() + Number(body.expires_in) * 1000 });
  }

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
      {telegram ? <Button type="button" outlined={emailEnabled} disabled={busy} onClick={openBot}>Войти через Telegram</Button> : null}
      {!emailEnabled && !telegram ? <p className="m-0">Вход временно недоступен. Попробуйте позже.</p> : null}
    </div>
  );
}
