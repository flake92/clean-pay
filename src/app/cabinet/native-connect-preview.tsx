"use client";

import { useEffect, useRef, useState } from "react";
import {
  decodeConnectionDestination, decodeOwnedConnectionRows, selectableConnection, type ConnectionRow,
} from "./native-connect-view";

import { decodeNativePaymentPreview, type NativePaymentPreview } from "./native-payment-preview-view";

const listPath = "/auth/v1/session/subscriptions";
const connectPath = listPath + "/connect";
const sessionPath = "/auth/v1/session";
const listError = "Не удалось загрузить список подписок.";
const connectError = "Ссылка для этой подписки недоступна.";
type RequestKind = "list" | "connect" | "history" | "logout";
type Operation = { controller: AbortController; kind: RequestKind };
type Revealed = { id: number; url: string };

function nativeRequest(path: string, method: "POST" | "DELETE", signal: AbortSignal) {
  return fetch(path, { method, signal, redirect: "error", cache: "no-store", credentials: "same-origin" });
}

export function NativeConnectPreview({ showPaymentPreview = false, showLimits = false }: { showPaymentPreview?: boolean; showLimits?: boolean } = {}) {
  const operation = useRef<Operation | null>(null);
  const showing = useRef<Revealed | null>(null);
  const [listObservedAt, setListObservedAt] = useState(0);
  const [rows, setRows] = useState<ConnectionRow[] | null>(null);
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [pending, setPending] = useState<RequestKind | null>("list");
  const [message, setMessage] = useState("");
  const [closed, setClosed] = useState(false);
  const [history, setHistory] = useState<NativePaymentPreview | null>(null);

  function start(kind: RequestKind) {
    operation.current?.controller.abort();
    const next = { controller: new AbortController(), kind };
    operation.current = next;
    return next;
  }

  function current(next: Operation) {
    return operation.current === next && !next.controller.signal.aborted;
  }

  useEffect(() => {
    const next = start("list");
    void (async () => {
      try {
        const response = await nativeRequest(listPath, "POST", next.controller.signal);
        const decoded = response.ok ? decodeOwnedConnectionRows(await response.json(), showLimits) : null;
        if (!current(next)) return;
        if (response.status === 401) setClosed(true);
        if (decoded) { setRows(decoded); setListObservedAt(Date.now()); }
        else setMessage(listError);
      } catch {
        if (current(next)) setMessage(listError);
      } finally {
        if (current(next)) {
          operation.current = null;
          setPending(null);
        }
      }
    })();
    return () => {
      operation.current?.controller.abort();
      operation.current = null;
      showing.current = null;
    };
  }, [showLimits]);

  useEffect(() => {
    function discardPrivateDestination() {
      setHistory(null);
      if (operation.current?.kind === "connect" || operation.current?.kind === "history") {
        operation.current.controller.abort();
        operation.current = null;
        setPending(null);
      }
      showing.current = null; setRevealed(null);
      setMessage("");
    }
    function hide() {
      if (document.visibilityState === "hidden") discardPrivateDestination();
    }
    window.addEventListener("pagehide", discardPrivateDestination);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("pagehide", discardPrivateDestination);
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);

  useEffect(() => {
    if (!revealed) return;
    const timeout = window.setTimeout(() => {
      if (showing.current === revealed) { showing.current = null; setRevealed(null); }
    }, 15_000);
    return () => window.clearTimeout(timeout);
  }, [revealed]);

  async function reveal(row: ConnectionRow) {
    if (closed || pending || !selectableConnection(row, listObservedAt)) return;
    const next = start("connect");
    showing.current = null; setPending("connect"); setRevealed(null); setMessage("");
    try {
      const result = await nativeRequest(connectPath + "?subscription_id=" + row.id, "POST", next.controller.signal);
      const url = result.ok ? decodeConnectionDestination(await result.json()) : null;
      if (!current(next)) return;
      if (result.status === 401) {
        setRows(null);
        setClosed(true);
      }
      if (url && document.visibilityState === "visible") {
        const destination = { id: row.id, url };
        showing.current = destination;
        setRevealed(destination);
      }
      else setMessage(connectError);
    } catch {
      if (current(next)) setMessage(connectError);
    } finally {
      if (current(next)) {
        operation.current = null;
        setPending(null);
      }
    }
  }

  async function copy(destination: Revealed) {
    if (closed || pending || showing.current !== destination || document.visibilityState !== "visible") return;
    try {
      await navigator.clipboard.writeText(destination.url);
      if (showing.current === destination) setMessage("Ссылка скопирована.");
    } catch {
      if (showing.current === destination) setMessage("Не удалось скопировать ссылку.");
    }
  }

  async function loadHistory() {
    if (!showPaymentPreview || closed || pending) return;
    const next = start("history");
    setHistory(null);
    setPending("history");
    setMessage("");
    try {
      const result = await nativeRequest("/auth/v1/session/transactions?page=1&page_size=20", "POST", next.controller.signal);
      const safe = result.ok ? decodeNativePaymentPreview(await result.json()) : null;
      if (!current(next) || document.visibilityState !== "visible") return;
      if (result.status === 401) {
        setRows(null);
        showing.current = null;
        setRevealed(null);
        setClosed(true);
      }
      if (safe) setHistory(safe);
      else setMessage("Не удалось загрузить платежи в RemnaShop.");
    } catch {
      if (current(next)) setMessage("Не удалось загрузить платежи в RemnaShop.");
    } finally {
      if (current(next)) { operation.current = null; setPending(null); }
    }
  }

  async function closeSession() {
    const next = start("logout");
    setHistory(null);
    showing.current = null; setPending("logout"); setRevealed(null); setRows(null); setClosed(true); setMessage("");
    try {
      const response = await nativeRequest(sessionPath, "DELETE", next.controller.signal);
      if (current(next)) setMessage(response.status === 204 ? "Вы вышли из кабинета."
        : "Ссылка скрыта, но выход не подтверждён. Повторите выход.");
    } catch {
      if (current(next)) setMessage("Ссылка скрыта, но выход не подтверждён. Повторите выход.");
    } finally {
      if (current(next)) { operation.current = null; setPending(null); }
    }
  }

  return <main className="p-4">
    <h1>Личный кабинет</h1>
    <p>Тестовый режим подключения подписки.</p>
    <p>Смена пароля в этом кабинете недоступна.</p>
    {showLimits ? <p>Докупка трафика и устройств в этом режиме недоступна.</p> : null}
    <button type="button" disabled={pending === "logout"} onClick={closeSession}>Выйти</button>
    {pending === "list" ? <p role="status">Загрузка подписок…</p> : null}
    {message ? <p role="status">{message}</p> : null}
    {!closed && rows ? <section aria-label="Подписки">
      {!rows.length ? <p>Нет подписок.</p> : <ul>{rows.map(row=><li key={row.id}>
        <span>Подписка №{row.id}</span>
        {showLimits && row.limits ? <p>Лимиты: трафик {row.limits.traffic > 0 ? row.limits.traffic + " ГБ" : "—"},
          устройства {row.limits.devices > 0 ? row.limits.devices : "—"}.</p> : null}{" "}
        {selectableConnection(row, listObservedAt) ? <button type="button" disabled={pending !== null}
          aria-label={"Получить ссылку для подписки №"+row.id} onClick={()=>reveal(row)}>Получить ссылку</button>
          : <span>Подключение недоступно</span>}
        {revealed?.id === row.id ? <p>
          <a href={revealed.url} target="_blank" rel="noreferrer noopener" referrerPolicy="no-referrer">Открыть ссылку</a>{" "}
          <button type="button" onClick={()=>copy(revealed)}>Скопировать ссылку</button>
        </p> : null}
      </li>)}</ul>}
    </section> : null}
    {!closed && showPaymentPreview ? <section aria-label="История платежей RemnaShop">
      <h2>Платежи в RemnaShop</h2>
      <p>Платежи из старой версии здесь не показаны.</p>
      <button type="button" disabled={pending !== null} onClick={loadHistory}>Показать платежи</button>
      {pending === "history" ? <p role="status">Загрузка платежей…</p> : null}
      {history ? <>
        {history.rows.length === 0 ? <p>В RemnaShop пока нет платежей.</p> : <ul>
          {history.rows.map(row => <li key={row.id}>{row.purchase}: {row.amount} {row.currency} ({row.status}){row.date ? " · " + row.date : ""}</li>)}
        </ul>}
        {history.total > history.rows.length ? <p>Показано {history.rows.length} из {history.total}.</p> : null}
      </> : null}
    </section> : null}
  </main>;
}
