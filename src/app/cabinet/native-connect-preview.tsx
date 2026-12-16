"use client";

import { useEffect, useRef, useState } from "react";
import {
  decodeConnectionDestination, decodeOwnedConnectionRows, selectableConnection, type ConnectionRow,
} from "./native-connect-view";

import { decodeLegacyPaymentPreview, type LegacyPaymentPreview } from "./native-legacy-payment-view";
import { decodeNativePaymentPreview, type NativePaymentPreview } from "./native-payment-preview-view";

import { decodeBaseOfferPreview, decodeBaseQuotePreview, decodeChangeQuotePreview, type BaseOffer, type BaseQuote, type ChangeQuote } from "./native-base-price-view";

import { decodeNativeDevices, type NativeDevice } from "./native-device-view";
import { NativeCheckoutFixturePanel } from "./native-checkout-fixture-panel";
import { NativeNamePreview } from "./native-name-preview";
import { NativeReferralPreviewSection } from "./native-referral-preview";

const listPath = "/auth/v1/session/subscriptions";
const connectPath = listPath + "/connect";
const sessionPath = "/auth/v1/session";
const listError = "Не удалось загрузить список подписок.";
const connectError = "Ссылка для этой подписки недоступна.";
type RequestKind = "list" | "connect" | "history" | "archive" | "devices" | "base-catalog" | "base-quote" | "logout";
type Operation = { controller: AbortController; kind: RequestKind };
type Revealed = { id: number; url: string };

function exactRubMinor(offer: BaseOffer, quote: BaseQuote) {
  if (offer.currency !== "RUB" || quote.currency !== "RUB" || offer.duration_days <= 0) return null;
  const [whole, fraction = ""] = quote.final_price.split(".");
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(fraction) || /[^0]/u.test(fraction.slice(2))) return null;
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
  return minor > 0n && minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(minor) : null;
}

function nativeRequest(path: string, method: "POST" | "DELETE", signal: AbortSignal) {
  return fetch(path, { method, signal, redirect: "error", cache: "no-store", credentials: "same-origin" });
}

export function NativeConnectPreview({ showPaymentPreview = false, showLegacyArchive = false, showLimits = false, showBasePrices = false, showRenewalPrices = false, showChangePrices = false, showName = false, showReferralSummary = false, showDevices = false, checkoutFixtureScope }: { showPaymentPreview?: boolean; showLegacyArchive?: boolean; showLimits?: boolean; showBasePrices?: boolean; showRenewalPrices?: boolean; showChangePrices?: boolean; showName?: boolean; showReferralSummary?: boolean; showDevices?: boolean; checkoutFixtureScope?: string } = {}) {
  const operation = useRef<Operation | null>(null);
  const showing = useRef<Revealed | null>(null);
  const [listObservedAt, setListObservedAt] = useState(0);
  const [rows, setRows] = useState<ConnectionRow[] | null>(null);
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [pending, setPending] = useState<RequestKind | null>("list");
  const [message, setMessage] = useState("");
  const [closed, setClosed] = useState(false);
  const [devices, setDevices] = useState<{ id: number; items: NativeDevice[] } | null>(null);
  const [deviceError, setDeviceError] = useState<number | null>(null);
  const [history, setHistory] = useState<NativePaymentPreview | null>(null);
  const [archive, setArchive] = useState<LegacyPaymentPreview | null>(null);
  const [archiveUnavailable, setArchiveUnavailable] = useState(false);

  const [baseCatalog, setBaseCatalog] = useState<ReturnType<typeof decodeBaseOfferPreview>>(null);
  const [baseQuote, setBaseQuote] = useState<{ offer: BaseOffer; quote: BaseQuote; renewId: number | null } | null>(null);
  const [renewalCatalog, setRenewalCatalog] = useState<{ renewId: number; catalog: NonNullable<ReturnType<typeof decodeBaseOfferPreview>> } | null>(null);
  const [changeCatalog, setChangeCatalog] = useState<{ changeId: number; catalog: NonNullable<ReturnType<typeof decodeBaseOfferPreview>> } | null>(null);
  const [changeQuote, setChangeQuote] = useState<{ changeId: number; offer: BaseOffer; quote: ChangeQuote } | null>(null);
  const fixtureMinor = checkoutFixtureScope && baseQuote?.renewId === null
    ? exactRubMinor(baseQuote.offer, baseQuote.quote) : null;

  function start(kind: RequestKind) {
    operation.current?.controller.abort();
    const next = { controller: new AbortController(), kind };
    operation.current = next;
    return next;
  }

  function startFromAction(kind: Exclude<RequestKind, "list">) {
    setDevices(null); setDeviceError(null);
    return start(kind);
  }

  function current(next: Operation) {
    return operation.current === next && !next.controller.signal.aborted;
  }

  useEffect(() => {
    const next = start("list");
    void (async () => {
      await Promise.resolve();
      if (!current(next)) return;
      setArchive(null); setArchiveUnavailable(false); setDevices(null); setDeviceError(null);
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
      setDevices(null); setDeviceError(null);
      setBaseCatalog(null); setBaseQuote(null); setRenewalCatalog(null); setChangeCatalog(null); setChangeQuote(null);
      setHistory(null); setArchive(null); setArchiveUnavailable(false);
      if (operation.current?.kind === "connect" || operation.current?.kind === "history" || operation.current?.kind === "archive" || operation.current?.kind === "devices" || operation.current?.kind === "base-catalog" || operation.current?.kind === "base-quote") {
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
    const next = startFromAction("connect");
    showing.current = null; setPending("connect"); setRevealed(null); setMessage("");
    try {
      const result = await nativeRequest(connectPath + "?subscription_id=" + row.id, "POST", next.controller.signal);
      const url = result.ok ? decodeConnectionDestination(await result.json()) : null;
      if (!current(next)) return;
      if (result.status === 401) {
        setRows(null);
        setBaseCatalog(null); setBaseQuote(null); setRenewalCatalog(null); setChangeCatalog(null); setChangeQuote(null);
        setArchive(null); setArchiveUnavailable(false); setClosed(true);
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

  async function loadDevices(row: ConnectionRow) {
    if (!showDevices || closed || pending || operation.current || document.visibilityState !== "visible"
      || row.id > 2147483647 || !rows?.includes(row) || !selectableConnection(row, listObservedAt)) return;
    const next = startFromAction("devices");
    setDevices(null); setDeviceError(null); setPending("devices"); setMessage("");
    try {
      const response = await nativeRequest(listPath + "/devices?subscription_id=" + row.id, "POST",
        AbortSignal.any([next.controller.signal, AbortSignal.timeout(8_000)]));
      const safe = response.status === 200 ? decodeNativeDevices(await response.json()) : null;
      if (!current(next) || document.visibilityState !== "visible") return;
      if (response.status === 401) {
        setRows(null); setClosed(true); setHistory(null); setArchive(null); setArchiveUnavailable(false);
        setBaseCatalog(null); setBaseQuote(null); setRenewalCatalog(null); setChangeCatalog(null); setChangeQuote(null);
        showing.current = null; setRevealed(null);
        setMessage("Сеанс завершён. Войдите снова.");
      } else if (safe && selectableConnection(row, listObservedAt)) setDevices({ id: row.id, items: safe });
      else setDeviceError(row.id);
    } catch {
      if (current(next) && document.visibilityState === "visible") setDeviceError(row.id);
    } finally {
      if (current(next)) { operation.current = null; setPending(null); }
    }
  }


  async function loadHistory() {
    if (!showPaymentPreview || closed || pending) return;
    const next = startFromAction("history");
    setHistory(null); setArchive(null); setArchiveUnavailable(false);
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
        setBaseCatalog(null); setBaseQuote(null); setRenewalCatalog(null); setChangeCatalog(null); setChangeQuote(null);
        setArchive(null); setArchiveUnavailable(false); setClosed(true);
      }
      if (safe) setHistory(safe);
      else setMessage("Не удалось загрузить платежи в RemnaShop.");
    } catch {
      if (current(next)) setMessage("Не удалось загрузить платежи в RemnaShop.");
    } finally {
      if (current(next)) { operation.current = null; setPending(null); }
    }
  }

  async function loadLegacyArchive() {
    if (!showLegacyArchive || closed || pending || operation.current || document.visibilityState !== "visible") return;
    const next = startFromAction("archive");
    setArchive(null); setArchiveUnavailable(false); setPending("archive");
    try {
      const result = await nativeRequest(sessionPath + "/legacy-transactions", "POST",
        AbortSignal.any([next.controller.signal, AbortSignal.timeout(12_000)]));
      const safe = result.status === 200 ? decodeLegacyPaymentPreview(await result.json()) : null;
      if (!current(next) || document.visibilityState !== "visible") return;
      if (result.status === 401) {
        setRows(null); setHistory(null);
        setBaseCatalog(null); setBaseQuote(null); setRenewalCatalog(null); setChangeCatalog(null); setChangeQuote(null);
        showing.current = null; setRevealed(null); setClosed(true);
      } else if (safe) setArchive(safe);
      else setArchiveUnavailable(true);
    } catch {
      if (current(next) && document.visibilityState === "visible") setArchiveUnavailable(true);
    } finally {
      if (current(next)) { operation.current = null; setPending(null); }
    }
  }

  async function loadBasePrice(offer?: BaseOffer, renewId: number | null = null, changeId: number | null = null) {
    const renewing = renewId !== null;
    const changing = changeId !== null;
    if ((renewing && changing) || !(changing ? showChangePrices : renewing ? showRenewalPrices : showBasePrices)
      || closed || pending || operation.current || document.visibilityState !== "visible") return;
    const target = changeId ?? renewId;
    if (target !== null && (!Number.isSafeInteger(target) || target < 1 || target > 2147483647
      || !rows?.some(row => row.id === target))) return;
    const available = changing ? (changeCatalog?.changeId === changeId ? changeCatalog.catalog : null)
      : renewing ? (renewalCatalog?.renewId === renewId ? renewalCatalog.catalog : null) : baseCatalog;
    if (offer && !available?.offers.includes(offer)) return;
    const kind = offer ? "base-quote" : "base-catalog";
    const next = startFromAction(kind);
    setPending(kind);
    setBaseQuote(null);
    setChangeQuote(null);
    if (!offer) {
      if (changing) setChangeCatalog(null);
      else if (renewing) setRenewalCatalog(null);
      else setBaseCatalog(null);
    }
    setMessage("");
    const failure = offer ? "Не удалось рассчитать стоимость." : "Не удалось загрузить тарифы.";
    const signal = AbortSignal.any([next.controller.signal, AbortSignal.timeout(12_000)]);
    const postJson = (path: string, value: object) => fetch(path, {
      method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error", signal,
      headers: { "content-type": "application/json" }, body: JSON.stringify(value),
    });
    try {
      const result = offer ? await postJson(
        changing ? "/auth/v1/session/subscriptions/change-quote" : renewing ? "/auth/v1/session/subscriptions/quote" : "/auth/v1/session/quote",
        { plan_id: offer.plan_id, duration_days: offer.duration_days, currency: offer.currency,
          ...(changing ? { change_subscription_id: changeId } : renewing ? { renew_subscription_id: renewId } : {}) },
      ) : renewing ? await postJson("/auth/v1/session/subscriptions/renewal-catalog", { subscription_id: renewId })
        : await nativeRequest("/auth/v1/session/catalog", "POST", signal);
      if (!current(next) || document.visibilityState !== "visible") return;
      if (result.status === 401) {
        setBaseCatalog(null); setRenewalCatalog(null); setChangeCatalog(null); setChangeQuote(null); setRows(null); setHistory(null);
        showing.current = null; setRevealed(null); setArchive(null); setArchiveUnavailable(false); setClosed(true);
        return;
      }
      const payload: unknown = result.status === 200 ? await result.json() : null;
      if (!current(next) || document.visibilityState !== "visible") return;
      if (offer && changing) {
        const quote = decodeChangeQuotePreview(payload, offer.currency);
        if (quote) setChangeQuote({ changeId, offer, quote });
        else {
          if (result.status === 404) setChangeCatalog(null);
          setMessage(failure);
        }
      } else if (offer) {
        const quote = decodeBaseQuotePreview(payload, offer.currency);
        if (quote) setBaseQuote({ offer, quote, renewId });
        else {
          if (result.status === 404) {
            if (renewing) setRenewalCatalog(null);
            else setBaseCatalog(null);
          }
          setMessage(failure);
        }
      } else {
        const scopeOk = !renewing || (typeof payload === "object" && payload !== null
          && "subscription_id" in payload && payload.subscription_id === renewId);
        const catalog = scopeOk ? decodeBaseOfferPreview(payload) : null;
        if (catalog) {
          if (changing) setChangeCatalog({ changeId, catalog });
          else if (renewing) setRenewalCatalog({ renewId, catalog });
          else setBaseCatalog(catalog);
        } else setMessage(failure);
      }
    } catch {
      if (current(next)) setMessage(failure);
    } finally {
      if (current(next)) { operation.current = null; setPending(null); }
    }
  }

  async function closeSession() {
    const next = startFromAction("logout");
    setBaseCatalog(null); setBaseQuote(null); setRenewalCatalog(null); setChangeCatalog(null); setChangeQuote(null);
    setHistory(null); setArchive(null); setArchiveUnavailable(false);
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
    {!closed && showName ? <NativeNamePreview /> : null}
    {!closed && showReferralSummary ? <NativeReferralPreviewSection /> : null}
    {showLimits ? <p>Докупка трафика и устройств в этом режиме недоступна.</p> : null}
    <button type="button" disabled={pending === "logout"} onClick={closeSession}>Выйти</button>
    {pending === "devices" ? <p role="status">Загрузка устройств…</p> : null}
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
        {showDevices && row.id <= 2147483647 && selectableConnection(row, listObservedAt) ?
          <button type="button" disabled={pending !== null} onClick={() => loadDevices(row)}
            aria-label={"Устройства подписки №" + row.id}>Показать устройства</button> : null}
        {showDevices && deviceError === row.id ? <p role="status">Не удалось загрузить устройства.</p> : null}
        {showDevices && devices?.id === row.id ? <section aria-label={"Устройства подписки №" + row.id}>
          <h3>Устройства</h3>
          {devices.items.length === 0 ? <p>Нет зарегистрированных устройств.</p> : <ul>
            {devices.items.map((device, index) => <li key={index}>{device.label}{device.detail ? " · " + device.detail : ""}</li>)}
          </ul>}
        </section> : null}

        {revealed?.id === row.id ? <p>
          <a href={revealed.url} target="_blank" rel="noreferrer noopener" referrerPolicy="no-referrer">Открыть ссылку</a>{" "}
          <button type="button" onClick={()=>copy(revealed)}>Скопировать ссылку</button>
        </p> : null}
      </li>)}</ul>}
    </section> : null}
    {!closed && showBasePrices ? <section aria-label="Оценка стоимости нового тарифа">
      <h2>Оценка стоимости нового тарифа</h2>
      <p>Показывает расчёт, но не оформляет заказ и не меняет подписку.</p>
      <button type="button" disabled={pending !== null} onClick={() => loadBasePrice()}>Показать тарифы</button>
      {pending === "base-catalog" || pending === "base-quote" ? <p role="status">Загрузка расчёта…</p> : null}
      {baseCatalog?.offers.length === 0 ? <p>Нет доступных вариантов.</p> : null}
      {baseCatalog?.offers.length ? <ul>{baseCatalog.offers.map(offer => <li
        key={offer.plan_id + "/" + offer.duration_days + "/" + offer.currency}>
        {offer.plan} · {offer.duration_days ? offer.duration_days + " дн." : "без указанного срока"} · {offer.currency}{" "}
        <button type="button" disabled={pending !== null} onClick={() => loadBasePrice(offer)}>Рассчитать</button>
      </li>)}</ul> : null}
      {baseCatalog && baseCatalog.total > baseCatalog.offers.length ? <p>Показаны только первые 40 вариантов.</p> : null}
      {baseQuote?.renewId === null ? <p role="status">{baseQuote.offer.plan}: {baseQuote.quote.final_price} {baseQuote.quote.currency}
        {" "} (до скидки: {baseQuote.quote.base_price} {baseQuote.quote.currency}).</p> : null}
      {checkoutFixtureScope && baseQuote?.renewId === null && pending === null
        && fixtureMinor !== null
        ? <NativeCheckoutFixturePanel enabled sessionScope={checkoutFixtureScope} selection={{
          planId: baseQuote.offer.plan_id, durationDays: baseQuote.offer.duration_days,
          amountMinor: fixtureMinor,
        }} /> : null}
    </section> : null}
    {!closed && showRenewalPrices && rows?.some(row => row.id <= 2147483647) ? <section aria-label="Оценка стоимости продления">
      <h2>Оценка стоимости продления</h2>
      <p>Показывает сумму для выбранной подписки. Срок и условия подписки не меняются.</p>
      <ul>{rows.filter(row => row.id <= 2147483647).map(row => <li key={row.id}>
        Подписка №{row.id}{" "}
        <button type="button" disabled={pending !== null} onClick={() => loadBasePrice(undefined, row.id)}
          aria-label={"Варианты продления подписки №" + row.id}>Варианты продления</button>
      </li>)}</ul>
      {renewalCatalog ? <>
        <h3>Варианты для подписки №{renewalCatalog.renewId}</h3>
        {renewalCatalog.catalog.offers.length === 0 ? <p>Нет доступных вариантов продления.</p> : <ul>
          {renewalCatalog.catalog.offers.map(offer => <li key={offer.plan_id + "/" + offer.duration_days + "/" + offer.currency}>
            {offer.plan} · {offer.duration_days ? offer.duration_days + " дн." : "без указанного срока"} · {offer.currency}{" "}
            <button type="button" disabled={pending !== null} onClick={() => loadBasePrice(offer, renewalCatalog.renewId)}>Рассчитать продление</button>
          </li>)}
        </ul>}
        {renewalCatalog.catalog.total > renewalCatalog.catalog.offers.length ? <p>Показаны только первые 40 вариантов.</p> : null}
      </> : null}
      {baseQuote && baseQuote.renewId !== null ? <p role="status">Продление подписки №{baseQuote.renewId}: {baseQuote.quote.final_price} {baseQuote.quote.currency}
        {" "} (до скидки: {baseQuote.quote.base_price} {baseQuote.quote.currency}).</p> : null}
    </section> : null}
    {!closed && showChangePrices && rows?.some(row => row.id <= 2147483647) ? <section aria-label="Оценка смены тарифа">
      <h2>Оценка смены тарифа</h2>
      <p>Показывает цену и возможный зачёт. Заказ не создаётся, тариф не меняется.</p>
      <ul>{rows.filter(row => row.id <= 2147483647).map(row => <li key={row.id}>
        Подписка №{row.id}{" "}
        <button type="button" disabled={pending !== null} onClick={() => loadBasePrice(undefined, null, row.id)}
          aria-label={"Тарифы для смены подписки №" + row.id}>Посмотреть тарифы</button>
      </li>)}</ul>
      {changeCatalog ? <>
        <h3>Тарифы для подписки №{changeCatalog.changeId}</h3>
        {changeCatalog.catalog.offers.length === 0 ? <p>В каталоге нет предложений.</p> : <ul>
          {changeCatalog.catalog.offers.map(offer => <li key={offer.plan_id + "/" + offer.duration_days + "/" + offer.currency}>
            {offer.plan} · {offer.duration_days ? offer.duration_days + " дн." : "без указанного срока"} · {offer.currency}{" "}
            <button type="button" disabled={pending !== null} onClick={() => loadBasePrice(offer, null, changeCatalog.changeId)}>Рассчитать смену</button>
          </li>)}
        </ul>}
        {changeCatalog.catalog.total > changeCatalog.catalog.offers.length ? <p>Показаны только первые 40 вариантов.</p> : null}
      </> : null}
      {changeQuote ? <p role="status">Подписка №{changeQuote.changeId}, {changeQuote.offer.plan}: {changeQuote.quote.final_price} {changeQuote.quote.currency}.
        {" "}Денежный зачёт: {changeQuote.quote.change_credit} {changeQuote.quote.currency}.
        {" "}Зачёт дней: {changeQuote.quote.change_credit_days}.</p> : null}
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
    {!closed && showLegacyArchive ? <section aria-label="Архив платежей до миграции">
      <h2>Платежи до миграции</h2>
      <p>Архив старой версии, только для просмотра.</p>
      <button type="button" disabled={pending !== null} onClick={loadLegacyArchive}>Показать архив</button>
      {pending === "archive" ? <p role="status">Загрузка архива…</p> : null}
      {archiveUnavailable ? <p role="status">Архив недоступен.</p> : null}
      {archive ? <>
        {archive.items.length === 0 ? <p>В архиве нет платежей.</p> : <ul>
          {archive.items.map((row, index) => <li key={index}>{row.amount} {row.currency} · {row.kind} · {row.status} · {row.createdAt.slice(0, 10)}</li>)}
        </ul>}
        {!archive.complete ? <p>Показаны только первые 20 записей.</p> : null}
      </> : null}
    </section> : null}
  </main>;
}
