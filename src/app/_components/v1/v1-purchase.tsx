"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Button, InputText } from "@/frontend/components/sakai/form-foundation";
import { callV1, days, money, period, reason } from "./v1-api";
import { FormMessage } from "./v1-message";

export type Purchase = { type: "NEW"; planCode?: string } | { type: "RENEW"; subscriptionId: number } | { type: "CHANGE"; subscriptionId: number; planId: number };
type Price = { currency: string; price: string; discounted_price: string | null };
type Plan = { id: number; name: string; durations: { days: number; prices: Price[] }[] };
type Method = { gateway_type: string; currency: string; method: string | null; name: string; requires_email: boolean; is_recommended: boolean };
type Quote = { base_price: string; final_price: string; currency: string; change_credit: string; change_credit_days: number };
type Offer = { quote: Quote; operation: string; selection: Record<string, unknown> };

const titles = { NEW: "Новая подписка", RENEW: "Продление", CHANGE: "Смена тарифа" };
const methodKey = (method: Method) => `${method.gateway_type}/${method.method ?? ""}`;

export function V1Purchase({ purchase, email, onClose }: { purchase: Purchase; email: string | null; onClose(): void }) {
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [methods, setMethods] = useState<Method[]>([]);
  const [term, setTerm] = useState<{ plan: Plan; days: number } | null>(null);
  const [method, setMethod] = useState<Method | null>(null);
  const [offer, setOffer] = useState<Offer | null>(null);
  const [receiptEmail, setReceiptEmail] = useState(email ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const request = useRef(0);

  useEffect(() => {
    let current = true;
    void Promise.all([
      purchase.type === "RENEW"
        ? callV1<{ items: Plan[] }>("/auth/v1/session/subscriptions/renewal-catalog", { subscription_id: purchase.subscriptionId })
        : purchase.type === "NEW" && purchase.planCode
          ? callV1<{ items: Plan[] }>("/auth/v1/session/catalog/plan", { code: purchase.planCode })
          : callV1<{ items: Plan[] }>("/auth/v1/session/catalog", null),
      callV1<{ items: Method[] }>("/auth/v1/session/checkout/methods"),
    ]).then(([catalog, list]) => {
      if (!current) return;
      if (!catalog.data || !list.data) { setError("Не удалось загрузить тарифы. Попробуйте чуть позже."); setPlans([]); return; }
      setPlans(purchase.type === "CHANGE" ? catalog.data.items.filter(plan => plan.id !== purchase.planId) : catalog.data.items);
      setMethods(list.data.items);
    });
    return () => { current = false; };
  }, [purchase]);

  const price = useCallback(async (next: { plan: Plan; days: number }, pay: Method) => {
    const ticket = ++request.current;
    setOffer(null); setBusy(true);
    const selection = {
      purchase_type: purchase.type, plan_id: next.plan.id, duration_days: next.days, currency: pay.currency,
      gateway_type: pay.gateway_type, payment_method: pay.method,
      subscription_id: purchase.type === "NEW" ? null : purchase.subscriptionId,
      ...(purchase.type === "NEW" && purchase.planCode ? { plan_code: purchase.planCode } : {}),
    };
    const result = await callV1<Quote & { outcome?: string }>("/auth/v1/session/checkout/quote", selection);
    if (ticket !== request.current) return; // the customer has already chosen something else
    setBusy(false);
    if (result.status === 200 && result.data) setOffer({ quote: result.data, operation: crypto.randomUUID(), selection });
    else setError(reason(result.data?.outcome));
  }, [purchase]);

  const available = term ? methods.filter(item => term.plan.durations.find(row => row.days === term.days)
    ?.prices.some(row => row.currency === item.currency)) : [];

  function pickTerm(plan: Plan, days: number) {
    const next = { plan, days };
    const usable = methods.filter(item => plan.durations.find(row => row.days === days)?.prices.some(row => row.currency === item.currency));
    const pay = usable.find(item => method && methodKey(item) === methodKey(method)) ?? usable[0] ?? null;
    setTerm(next); setMethod(pay); setError(""); setOffer(null);
    if (pay) void price(next, pay);
  }
  async function pay() {
    if (!offer || !term || !method || busy) return;
    setBusy(true); setError("");
    const result = await callV1<{ outcome: string; payment_url?: string | null }>("/auth/v1/session/checkout", {
      operation_id: offer.operation, selection: offer.selection, expected_price: offer.quote.final_price,
      customer_email: receiptEmail.trim() || null,
    }, 45_000);
    if (result.status === 201 && result.data) {
      if (result.data.payment_url) window.location.assign(result.data.payment_url);
      else setDone(true);
      return;
    }
    setBusy(false);
    // The same operation is repeated after a lost answer, so it cannot create a second order.
    setError(result.status === 0 || result.status >= 500 ? "Не удалось получить ответ. Нажмите ещё раз: второй заказ не появится."
      : result.status === 400 ? "Проверьте e-mail." : reason(result.data?.outcome));
    if (["price_changed", "operation_reused"].includes(result.data?.outcome ?? "")) void price(term, method);
  }

  if (done) {
    return (
      <section className="surface-card border-round p-4 flex flex-column gap-3">
        <h2 className="m-0 text-xl">Готово</h2><p className="m-0">Оплата не нужна: подписка уже оформлена.</p>
        <Button type="button" onClick={onClose}>В кабинет</Button>
      </section>
    );
  }
  return (
    <section className="surface-card border-round p-4 flex flex-column gap-4" aria-busy={busy || !plans}>
      <div className="flex justify-content-between align-items-center gap-3">
        <h2 className="m-0 text-xl">{titles[purchase.type]}</h2>
        <Button type="button" text disabled={busy && Boolean(offer)} onClick={onClose}>Назад</Button>
      </div>
      {!plans ? <p className="m-0" role="status">Загружаем тарифы…</p> : null}
      {plans?.length === 0 && !error ? <p className="m-0">Подходящих тарифов сейчас нет.</p> : null}
      {plans?.map(plan => (
        <fieldset key={plan.id} className="border-1 surface-border border-round p-3 flex flex-column gap-2">
          <legend className="font-bold px-2">{plan.name}</legend>
          {plan.durations.map(row => {
            const shown = row.prices.find(item => item.currency === (method?.currency ?? methods[0]?.currency)) ?? row.prices[0];
            return (
              <label key={row.days} className="flex align-items-center justify-content-between gap-3 cursor-pointer">
                <span className="flex align-items-center gap-2"><input type="radio" name="term" disabled={busy}
                  checked={term?.plan.id === plan.id && term.days === row.days} onChange={() => pickTerm(plan, row.days)} />{period(row.days)}</span>
                <span>{money(shown.discounted_price ?? shown.price, shown.currency)}</span>
              </label>
            );
          })}
        </fieldset>
      ))}
      {term && available.length === 0 ? <p className="m-0">Для этого тарифа нет доступного способа оплаты.</p> : null}
      {term && available.length > 0 ? (
        <fieldset className="border-1 surface-border border-round p-3 flex flex-column gap-2">
          <legend className="font-bold px-2">Способ оплаты</legend>
          {available.map(item => (
            <label key={methodKey(item)} className="flex align-items-center gap-2 cursor-pointer">
              <input type="radio" name="method" disabled={busy} checked={method !== null && methodKey(method) === methodKey(item)}
                onChange={() => { setMethod(item); setError(""); void price(term, item); }} />{item.name}
            </label>
          ))}
        </fieldset>
      ) : null}
      {offer && method ? (
        <div className="flex flex-column gap-3">
          {Number(offer.quote.change_credit) > 0 ? <p className="m-0">Остаток текущей подписки учтён: {money(offer.quote.change_credit, offer.quote.currency)}.</p> : null}
          {offer.quote.change_credit_days > 0 ? <p className="m-0">За остаток добавим {days(offer.quote.change_credit_days)}.</p> : null}
          {method.requires_email && Number(offer.quote.final_price) > 0 ? (
            <label className="flex flex-column gap-2">E-mail для чека
              <InputText type="email" required maxLength={255} value={receiptEmail} onChange={event => setReceiptEmail(event.currentTarget.value)} /></label>
          ) : null}
        </div>
      ) : null}
      <FormMessage text={error} />
      {offer ? (
        <Button type="button" disabled={busy || Boolean(method?.requires_email && Number(offer.quote.final_price) > 0 && !receiptEmail.trim())} onClick={pay}>
          {Number(offer.quote.final_price) > 0 ? `Оплатить ${money(offer.quote.final_price, offer.quote.currency)}` : "Оформить бесплатно"}
        </Button>
      ) : null}
    </section>
  );
}
