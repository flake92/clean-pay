"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/frontend/components/sakai/form-foundation";
import { decodeNativeReferralPreview, type NativeReferralPreview } from "./native-referral-preview-view";

const route = "/auth/v1/session/referrals";
const unavailable = "Не удалось загрузить реферальную сводку.";

export function NativeReferralPreviewSection() {
  const operation = useRef<AbortController | null>(null);
  const [summary, setSummary] = useState<NativeReferralPreview | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    function discard() {
      operation.current?.abort();
      operation.current = null;
      setSummary(null); setPending(false); setMessage("");
    }
    function onVisibilityChange() {
      if (document.visibilityState === "hidden") discard();
    }
    window.addEventListener("pagehide", discard);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", discard);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      operation.current?.abort();
      operation.current = null;
    };
  }, []);

  async function load() {
    if (operation.current || document.visibilityState !== "visible") return;
    const token = new AbortController();
    operation.current = token;
    const current = () => operation.current === token && !token.signal.aborted;
    setSummary(null); setPending(true); setMessage("");
    try {
      const response = await fetch(route, {
        method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error",
        signal: AbortSignal.any([token.signal, AbortSignal.timeout(8000)]),
      });
      const value = response.ok ? decodeNativeReferralPreview(await response.json()) : null;
      if (!current()) return;
      if (value) setSummary(value);
      else setMessage(unavailable);
    } catch {
      if (current()) setMessage(unavailable);
    } finally {
      if (current()) {
        operation.current = null;
        setPending(false);
      }
    }
  }

  return <section aria-label="Реферальная сводка RemnaShop" aria-busy={pending}>
    <h2>Реферальная сводка</h2>
    <Button type="button" disabled={pending} onClick={() => void load()}>Показать реферальную сводку</Button>
    {message ? <p role="status">{message}</p> : null}
    {summary ? <dl>
      <dt>Реферальный код</dt><dd>{summary.referralCode ?? "Не назначен"}</dd>
      <dt>Баллы</dt><dd>{summary.pointsBalance}</dd>
      <dt>Бонусные дни</dt><dd>{summary.bonusDays}</dd>
      {summary.countsByLevel.map(({ level, count }) => <div key={level}>
        <dt>Приглашённые: уровень {level}</dt><dd>{count}</dd>
      </div>)}
    </dl> : null}
  </section>;
}
