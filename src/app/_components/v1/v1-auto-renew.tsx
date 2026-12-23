"use client";

import { useCallback, useEffect, useState } from "react";

import { callV1, dateText, money, period, reason } from "./v1-api";
import { Btn, Card, Dialog, FormMessage, Icon, Row } from "./v1-ui";

type Renewal = { enabled: boolean; available: boolean; can_disable: boolean; paused: boolean; retrying: boolean; payment_pending: boolean;
  next_payment_at?: string | null; amount_limit?: string | null; currency?: string | null; duration_days?: number | null;
  terms?: { terms_id: string; summary: string; text: string } | null };
const root = "/auth/v1/session/subscriptions/auto-renew";

function stateText(state: Renewal) {
  if (state.payment_pending) return "Платёж обрабатывается.";
  if (state.retrying) return "Последнее списание не прошло. Повторим автоматически.";
  if (state.paused) return "Приостановлено. Продлите подписку вручную.";
  const price = state.amount_limit && state.currency ? `до ${money(state.amount_limit, state.currency)}` : null;
  const every = state.duration_days ? `за ${period(state.duration_days)}` : null;
  const terms = [price, every].filter(Boolean).join(" ");
  if (!state.enabled) return terms ? `Будем списывать ${terms} незадолго до окончания.` : "Подписка продлится сама незадолго до окончания.";
  return `${state.next_payment_at ? `Следующее списание ${dateText(state.next_payment_at)}` : "Подписка продлится сама"}${terms ? `, ${terms}` : ""}.`;
}

/** Nothing at all is shown where the shop offers no automatic payments. */
export function V1AutoRenew({ subscriptionId }: { subscriptionId: number }) {
  const [state, setState] = useState<Renewal | null>(null);
  const [terms, setTerms] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const result = await callV1<Renewal>(root, { subscription_id: subscriptionId });
    if (result.status === 200) setState(result.data);
  }, [subscriptionId]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void load(); }, [load]);

  if (!state || (!state.enabled && !(state.available && state.terms))) return null;
  async function set(enabled: boolean) {
    setBusy(true); setError("");
    const result = await callV1<{ code?: string }>(root + "/set", { subscription_id: subscriptionId, enabled,
      ...(enabled ? { terms_id: state?.terms?.terms_id } : {}) });
    if (result.status !== 204) setError(reason(result.data?.code));
    setTerms(false);
    await load();
    setBusy(false);
  }
  return (
    <Card className="cab-list">
      <ul><Row icon={<Icon name="sync" />} title={state.enabled ? "Автопродление включено" : "Автопродление выключено"} hint={stateText(state)}
        action={state.enabled && !state.can_disable ? null : <div className="cab-actions">{state.enabled
          ? <Btn className="is-small" busy={busy} aria-label="Выключить автопродление" onClick={() => set(false)}>Выключить</Btn>
          : <Btn tone="accent" className="is-small" aria-label="Включить автопродление" onClick={() => setTerms(true)}>Включить</Btn>}</div>} /></ul>
      <FormMessage text={error} />
      {terms && state.terms ? (
        <Dialog title="Условия автопродления" icon="sync" onClose={() => setTerms(false)} actions={<>
          <Btn onClick={() => setTerms(false)}>Отмена</Btn>
          <Btn tone="accent" busy={busy} onClick={() => set(true)}>Согласиться и включить</Btn></>}>
          <p><strong>{state.terms.summary}</strong></p><p className="cab-pre">{state.terms.text}</p>
        </Dialog>
      ) : null}
    </Card>
  );
}
