"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { callV1, reason } from "./v1-api";
import { markFeedRead } from "./v1-store";
import { Btn, Card, FormMessage, Icon, Loading, useConfirm } from "./v1-ui";

type Item = { id: number; title: string; body: string; url: string; created_at: string; read: boolean };
const root = "/auth/v1/session/notifications";
const when = (value: string) => new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(new Date(value));

/** RemnaShop's own addresses of the pages a notification may lead to; anything else stays a plain text. */
export function feedTarget(url: string) {
  let path: URL;
  try { path = new URL(url, "https://cabinet.invalid"); } catch { return null; }
  if (path.hostname !== "cabinet.invalid" && path.origin !== window.location.origin) return null;
  const subscription = path.searchParams.get("sub");
  if (path.pathname === "/") {
    return subscription && path.searchParams.get("renew") === "1" && /^[1-9]\d{0,8}$/u.test(subscription) ? `/tariffs?renew=${subscription}` : "/cabinet";
  }
  if (path.pathname.startsWith("/purchase")) return "/tariffs";
  if (path.pathname.startsWith("/invite")) return "/referral";
  return path.pathname.startsWith("/profile/payments") ? "/profile/payments" : path.pathname.startsWith("/profile") ? "/profile" : "/cabinet";
}

export function V1Notifications() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ask, question] = useConfirm();
  useEffect(() => {
    let current = true;
    void callV1<{ items: Item[]; unread_count: number }>(root).then(({ data }) => {
      if (!current) return;
      if (!data) { setError("Не удалось загрузить уведомления. Попробуйте чуть позже."); return; }
      setItems(data.items);
      if (data.unread_count > 0) void callV1(root + "/read").then(({ status }) => { if (status === 204) markFeedRead(); });
    });
    return () => { current = false; };
  }, []);
  async function clear() {
    if (!await ask({ title: "Очистить уведомления?", text: "Список станет пустым. Письма и сообщения бота останутся.", action: "Очистить" })) return;
    setBusy(true);
    const result = await callV1<{ code?: string }>(root + "/clear");
    setBusy(false);
    if (result.status === 204) { setItems([]); markFeedRead(); } else setError(reason(result.data?.code));
  }
  if (!items) return error ? <FormMessage text={error} /> : <Loading label="Загружаем уведомления…" blocks={2} />;
  return (
    <Card title={items.length ? "За последнее время" : undefined} className="cab-list"
      action={items.length ? <Btn className="is-small" busy={busy} onClick={clear}>Очистить</Btn> : null}>
      <FormMessage text={error} />
      {items.length === 0 ? <div className="cab-empty"><span className="cab-dot is-big"><Icon name="bell" /></span><p>Уведомлений нет.</p></div> : null}
      <ul className="cab-feed">{items.map(item => {
        const target = feedTarget(item.url);
        const text = <><strong>{item.title}</strong><span className="cab-pre">{item.body}</span><time dateTime={item.created_at}>{when(item.created_at)}</time></>;
        return <li key={item.id} data-new={item.read ? undefined : ""}>{target ? <Link href={target} prefetch={false}>{text}</Link> : <div>{text}</div>}</li>;
      })}</ul>
      {question}
    </Card>
  );
}
