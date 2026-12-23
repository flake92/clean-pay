"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";

import { callV1, reason } from "./v1-api";
import { Btn, Card, FormMessage } from "./v1-ui";

type Pending = { items: { revision_id: number; kind: string; title: string; body: string }[]; is_update: boolean };
// Asked once per opening of the cabinet: moving between its pages does not repeat the question.
let answered = false;
export const forgetConsent = () => { answered = false; };

/**
 * Stops the customer at the documents the shop asks to accept. A shop that does
 * not answer must not close the cabinet, so then the page simply stays open.
 */
export function ConsentGate({ onSignOut, children }: { onSignOut(): void; children?: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const { data } = await callV1<Pending>("/auth/v1/session/consents");
    if (data) answered = data.items.length === 0;
    setPending(data);
    return data;
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { if (!answered) void load(); }, [load]);
  if (!pending?.items.length) return children;

  const consent = pending.items.every(item => item.kind === "PERSONAL_DATA_CONSENT");
  async function accept() {
    if (!pending || busy) return;
    setBusy(true); setError("");
    const result = await callV1<{ code?: string }>("/auth/v1/session/consents/accept", { revision_ids: pending.items.map(item => item.revision_id) });
    if (result.status !== 204) setError(reason(result.data?.code));
    // The shop may ask for the next document, or for a text changed meanwhile.
    else await load();
    setBusy(false);
  }
  return (
    <Card title={consent ? "Нужно ваше согласие" : pending.is_update ? "Документы изменились" : "Примите условия"} icon="file">
      <p>{consent ? "Без него мы не можем обслуживать вашу подписку. Прочитайте документ и подтвердите."
        : "Прочитайте документы и подтвердите, что согласны с ними."}</p>
      {pending.items.map(item => <details key={item.revision_id} className="cab-document" open={pending.items.length === 1}>
        <summary>{item.title}</summary><div className="cab-pre" tabIndex={0} role="region" aria-label={item.title}>{item.body}</div></details>)}
      <FormMessage text={error} />
      <div className="cab-actions">
        <Btn tone="primary" busy={busy} onClick={accept}>{consent ? "Даю согласие" : "Принимаю"}</Btn>
        <Btn tone="plain" disabled={busy} onClick={onSignOut}>Выйти</Btn>
      </div>
    </Card>
  );
}
