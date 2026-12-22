"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

import { Button, InputText } from "@/frontend/components/sakai/form-foundation";
import { callV1, reason } from "./v1-api";
import { Card } from "./v1-card";
import { FormMessage } from "./v1-message";

type Kind = "TELEGRAM" | "EMAIL" | "GOOGLE" | "YANDEX";
type Identity = { kind: Kind; linked: boolean; label: string | null; editable: boolean };
type LinkResult = { status: "linked" | "already_linked" | "merge_required"; merge_token?: string | null;
  other?: { subscriptions: number; transactions: number } | null; code?: string };
type Merge = { token: string; subscriptions: number; transactions: number };
const root = "/auth/v1/session/account";
const names: Record<Kind, string> = { TELEGRAM: "Telegram", EMAIL: "E-mail", GOOGLE: "Google", YANDEX: "Яндекс" };

/** Name and sign-in methods. onChanged: the account itself may now hold more subscriptions. */
export function V1Account({ name, onChanged }: { name: string; onChanged(): void }) {
  const [items, setItems] = useState<Identity[] | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: "error" | "success" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(name);
  const [mail, setMail] = useState<{ email: string; code: string; sent: boolean } | null>(null);
  const [bot, setBot] = useState<{ url: string; token: string; until: number } | null>(null);
  const [merge, setMerge] = useState<Merge | null>(null);
  const fail = (text: string) => setMessage({ text, tone: "error" });
  const succeed = (text: string) => setMessage({ text, tone: "success" });

  const load = useCallback(async () => {
    const result = await callV1<{ items: Identity[] }>(root + "/identities");
    const loaded = result.status === 200 && result.data ? result.data.items : null;
    setItems(loaded ?? []);
    if (!loaded && result.status !== 401) setMessage({ text: "Не удалось загрузить способы входа.", tone: "error" });
    return loaded;
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void load(); }, [load]);

  const linked = useCallback((result: LinkResult) => {
    setMail(null); setBot(null);
    if (result.status === "merge_required" && result.merge_token && result.other) {
      setMessage(null);
      setMerge({ token: result.merge_token, ...result.other });
      return;
    }
    setMessage({ text: "Готово: теперь можно входить и этим способом.", tone: "success" });
    void load(); onChanged();
  }, [load, onChanged]);

  useEffect(() => {
    if (!bot) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const result = await callV1<LinkResult>(root + "/telegram/check", { token: bot.token });
      if (stopped || result.status === 401) return;
      if (result.status === 200 && result.data) return linked(result.data);
      const waiting = result.status !== 409 || ["UNAVAILABLE", "RATE_LIMITED"].includes(result.data?.code ?? "");
      if (waiting && Date.now() < bot.until) { timer = setTimeout(check, 2500); return; }
      setBot(null);
      // The answer that linked the account may have been lost on the way: look before reporting.
      const now = await load();
      if (stopped) return;
      if (now?.some(item => item.kind === "TELEGRAM" && item.linked)) return linked({ status: "linked" });
      setMessage({ text: reason(waiting ? "DEEPLINK_EXPIRED" : result.data?.code), tone: "error" });
    };
    timer = setTimeout(check, 2500);
    return () => { stopped = true; clearTimeout(timer); };
  }, [bot, linked, load]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setMessage(null);
    await action();
    setBusy(false);
  }
  const rename = (event: FormEvent) => { event.preventDefault(); void run(async () => {
    const result = await callV1<{ code?: string }>(root + "/name", { name: draft.trim() });
    if (result.status !== 204) return fail(result.status === 400 ? "Проверьте имя: не больше 64 символов." : reason(result.data?.code));
    succeed("Имя сохранено."); onChanged();
  }); };
  const sendMail = (event: FormEvent) => { event.preventDefault(); if (mail) void run(async () => {
    if (!mail.sent) {
      const result = await callV1<{ code?: string }>(root + "/email/code", { email: mail.email });
      if (result.status === 204) return setMail({ ...mail, sent: true });
      return fail(result.status === 400 ? "Проверьте адрес." : result.status === 429 ? reason("RATE_LIMITED") : reason(result.data?.code));
    }
    const result = await callV1<LinkResult>(root + "/email/verify", { email: mail.email, code: mail.code });
    if (result.status === 200 && result.data) return linked(result.data);
    setMail({ ...mail, code: "" });
    fail(result.status === 400 ? reason("EMAIL_CODE_INVALID") : reason(result.data?.code));
  }); };
  const openBot = () => run(async () => {
    const result = await callV1<{ bot_url: string; token: string; expires_in: number; code?: string }>(root + "/telegram/start");
    if (result.status !== 200 || !result.data) return fail(reason(result.data?.code));
    setBot({ url: result.data.bot_url, token: result.data.token, until: Date.now() + result.data.expires_in * 1000 });
  });
  const unlink = (item: Identity) => {
    if (!window.confirm(`Отвязать ${names[item.kind]}? Войти этим способом больше не получится.`)) return;
    void run(async () => {
      const result = await callV1<{ code?: string }>(root + "/unlink", { kind: item.kind });
      if (result.status !== 204) return fail(reason(result.data?.code));
      succeed(`${names[item.kind]} отвязан.`); await load(); onChanged();
    });
  };
  const confirmMerge = () => run(async () => {
    if (!merge) return;
    const result = await callV1<{ code?: string }>(root + "/merge", { merge_token: merge.token }, 45_000);
    setMerge(null);
    // After a lost answer the accounts may already be one, so show what there is now.
    await load(); onChanged();
    if (result.status === 204) succeed("Аккаунты объединены.");
    else fail(result.status === 409 ? reason(result.data?.code) : "Не удалось узнать результат. Проверьте способы входа и подписки.");
  });

  if (merge) {
    return (
      <Card title="Объединить аккаунты?">
        <p className="m-0 line-height-3">Этот способ входа уже принадлежит другому вашему аккаунту. В нём подписок: {merge.subscriptions}, платежей: {merge.transactions}.
          {" "}Всё это перейдёт в текущий аккаунт, а другой закроется. Отменить объединение нельзя.</p>
        <Button type="button" disabled={busy} onClick={confirmMerge}>Объединить</Button>
        <Button type="button" text disabled={busy} onClick={() => setMerge(null)}>Не объединять</Button>
      </Card>
    );
  }
  const count = items?.filter(item => item.linked).length ?? 0;
  return (
    <Card title="Профиль и вход">
      <form className="flex flex-column gap-2" onSubmit={rename}>
        <label className="flex flex-column gap-2">Имя
          <InputText value={draft} required maxLength={64} autoComplete="name" onChange={event => setDraft(event.currentTarget.value)} /></label>
        {draft.trim() && draft.trim() !== name ? <Button type="submit" outlined disabled={busy}>Сохранить имя</Button> : null}
      </form>
      <FormMessage text={message?.text ?? ""} tone={message?.tone} />
      {!items ? <p className="m-0 text-600" role="status">Загружаем способы входа…</p> : null}
      <ul className="list-none p-0 m-0 flex flex-column gap-2">
        {items?.filter(item => item.linked || (item.editable && (item.kind === "EMAIL" || item.kind === "TELEGRAM"))).map(item => (
          <li key={item.kind} className="flex justify-content-between align-items-center gap-3">
            <span>{names[item.kind]}<small className="block text-600">{item.linked ? item.label : "Не привязан"}</small></span>
            {item.linked
              ? item.editable && count > 1 ? <Button type="button" text severity="danger" disabled={busy} onClick={() => unlink(item)}>Отвязать</Button> : null
              : <Button type="button" outlined disabled={busy || Boolean(mail || bot)} aria-label={`Привязать ${names[item.kind]}`}
                onClick={() => item.kind === "EMAIL" ? setMail({ email: "", code: "", sent: false }) : void openBot()}>Привязать</Button>}
          </li>
        ))}
      </ul>
      {bot ? (
        <div className="flex flex-column gap-2">
          <p className="m-0 line-height-3">Откройте бота и подтвердите привязку. Эта страница продолжит сама.</p>
          <a className="p-button justify-content-center no-underline" href={bot.url} target="_blank" rel="noreferrer">Открыть Telegram</a>
          <Button type="button" text onClick={() => setBot(null)}>Отменить</Button>
        </div>
      ) : null}
      {mail ? (
        <form className="flex flex-column gap-2" onSubmit={sendMail}>
          <label className="flex flex-column gap-2">Новый e-mail
            <InputText type="email" required maxLength={255} autoComplete="email" value={mail.email} disabled={mail.sent || busy}
              onChange={event => setMail({ ...mail, email: event.currentTarget.value })} /></label>
          {mail.sent ? (
            <label className="flex flex-column gap-2">Код из письма
              <InputText required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" value={mail.code} disabled={busy}
                onChange={event => setMail({ ...mail, code: event.currentTarget.value })} /></label>
          ) : null}
          <Button type="submit" disabled={busy}>{mail.sent ? "Подтвердить" : "Получить код"}</Button>
          <Button type="button" text disabled={busy} onClick={() => { setMail(null); setMessage(null); }}>Отменить</Button>
        </form>
      ) : null}
    </Card>
  );
}
