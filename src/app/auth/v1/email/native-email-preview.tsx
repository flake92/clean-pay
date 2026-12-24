"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { Button, InputText } from "@/frontend/components/sakai/form-foundation";
import { TurnstileWidget, type TurnstileHandle } from "@/frontend/components/turnstile-widget";
import { emailCodeCaptchaAction } from "@/shared/auth/email-code-captcha";
import { prepareNativeEmailCodeRequest } from "./native-email-availability";

const requestPath = "/auth/v1/email/request-code";
const verifyPath = "/auth/v1/email/verify";
const destination = "/cabinet?native=connect";
const requestError = "Не удалось запросить код. Попробуйте позже.";
const rateError = "Слишком много попыток. Попробуйте позже.";
const verifyError = "Не удалось подтвердить код. Запросите новый.";

export function NativeEmailPreview({ turnstileSiteKey }: { turnstileSiteKey?: string } = {}) {
  const operation = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [awaitingCode, setAwaitingCode] = useState(false);
  const [message, setMessage] = useState("");
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const challenge = useRef<TurnstileHandle | null>(null);
  const setChallenge = useCallback((handle: TurnstileHandle) => { challenge.current = handle; }, []);

  useEffect(() => () => operation.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operation.current) return;
    const payload = awaitingCode
      ? (/^[0-9]{6}$/u.test(code) ? { code } : null)
      : prepareNativeEmailCodeRequest(email, Boolean(turnstileSiteKey), captchaToken);
    if (!payload) return;
    if (!awaitingCode && turnstileSiteKey) setCaptchaToken(null);
    const controller = new AbortController();
    operation.current = controller;
    setPending(true);
    setMessage("");
    let navigating = false;
    try {
      const response = await fetch(awaitingCode ? verifyPath : requestPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(awaitingCode ? 12_000 : 18_000)]),
        body: JSON.stringify(payload),
      });
      if (controller.signal.aborted) return;
      if (response.status === 204) {
        if (awaitingCode) {
          window.location.assign(destination);
          navigating = true;
        } else {
          setAwaitingCode(true);
        }
        return;
      }
      setMessage(response.status === 429 ? rateError : awaitingCode ? verifyError : requestError);
      if (awaitingCode) {
        setCode("");
        setAwaitingCode(false);
      }
    } catch {
      if (!controller.signal.aborted) {
        if (awaitingCode) {
          setCode("");
          setAwaitingCode(false);
        }
        setMessage(awaitingCode ? verifyError : requestError);
      }
    } finally {
      if (!controller.signal.aborted && !awaitingCode && turnstileSiteKey) challenge.current?.reset();
      if (!controller.signal.aborted && !navigating) {
        operation.current = null;
        setPending(false);
      }
    }
  }

  return (
    <form className="flex flex-column gap-3" onSubmit={submit} aria-busy={pending}>
      <label className="flex flex-column gap-2">
        E-mail
        <InputText type="email" name="email" autoComplete="email" required maxLength={255}
          value={email} onChange={(event) => setEmail(event.currentTarget.value)}
          disabled={awaitingCode || pending} />
      </label>
      {awaitingCode ? (
        <label className="flex flex-column gap-2">
          Код из письма
          <InputText type="text" name="code" autoComplete="one-time-code" inputMode="numeric"
            pattern="[0-9]{6}" maxLength={6} required value={code}
            onChange={(event) => setCode(event.currentTarget.value)} disabled={pending}
            />
        </label>
      ) : null}
      {turnstileSiteKey && !awaitingCode ? (
        <TurnstileWidget action={emailCodeCaptchaAction} siteKey={turnstileSiteKey}
          onToken={setCaptchaToken} onReady={setChallenge} />
      ) : null}
      <Button type="submit" disabled={pending || Boolean(turnstileSiteKey && !awaitingCode && !captchaToken)}>
        {awaitingCode ? "Подтвердить код" : "Запросить код"}
      </Button>
      {awaitingCode ? (
        <Button type="button" disabled={pending} text
          onClick={() => { setAwaitingCode(false); setCode(""); setMessage(""); }}>
          Запросить другой код
        </Button>
      ) : null}
      <p role="status">{message}</p>
    </form>
  );
}
