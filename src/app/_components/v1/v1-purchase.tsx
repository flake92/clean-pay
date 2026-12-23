"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { callV1, dateText, days, money, period, reason } from "./v1-api";
import { Btn, Card, FormMessage, Icon, Loading } from "./v1-ui";

export type Purchase = { type: "NEW"; planCode?: string } | { type: "RENEW"; subscriptionId: number } | { type: "CHANGE"; subscriptionId: number; planId: number };
type Price = { currency: string; price: string; discounted_price: string | null };
type Plan = { id: number; name: string; durations: { days: number; prices: Price[] }[]; description?: string | null; badge?: string | null;
  traffic_limit?: number; device_limit?: number; discount_percent?: number; discount_ends_at?: string | null };
type Method = { gateway_type: string; currency: string; method: string | null; name: string; requires_email: boolean; is_recommended: boolean };
type Quote = { base_price: string; final_price: string; currency: string; change_credit: string; change_credit_days: number };
type Offer = { quote: Quote; operation: string; selection: Record<string, unknown> };

const badges: Record<string, string> = { POPULAR: "Популярный", BEST_VALUE: "Выгодный" };
const payable = (price: Price) => Number(price.discounted_price ?? price.price);
/** RemnaShop counts 30 days as one month and 365 as twelve. */
const months = (length: number) => length % 365 === 0 ? length / 365 * 12 : length / 30;
const priceIn = (row: Plan["durations"][number], currency: string | undefined) => row.prices.find(item => item.currency === currency) ?? row.prices[0];

/** The lowest price of a month, which is what plans are compared by. */
function fromPrice(plan: Plan, currency: string | undefined) {
  const rows = plan.durations.map(row => ({ days: row.days, price: priceIn(row, currency) }));
  const monthly = rows.filter(row => row.days >= 30).map(row => ({ ...row, month: payable(row.price) / months(row.days) }));
  const best = monthly.sort((a, b) => a.month - b.month)[0];
  if (best) return { text: `от ${money(Math.round(best.month), best.price.currency)}/мес`, hint: best.days === 30 ? "" : `при оплате за ${period(best.days)}` };
  const first = rows[0];
  return { text: money(payable(first.price), first.price.currency), hint: period(first.days) };
}

function PlanFacts({ plan }: { plan: Plan }) {
  return (
    <ul className="cab-plan__facts">
      {plan.traffic_limit === undefined ? null : <li><span className="cab-dot"><Icon name="gauge" /></span>{plan.traffic_limit ? `${plan.traffic_limit} ГБ трафика` : "Безлимитный трафик"}</li>}
      {plan.device_limit === undefined ? null : <li><span className="cab-dot"><Icon name="mobile" /></span>{plan.device_limit ? `Устройств: ${plan.device_limit}` : "Устройств сколько угодно"}</li>}
    </ul>
  );
}

const methodKey = (method: Method) => `${method.gateway_type}/${method.method ?? ""}`;

export function V1Purchase({ purchase, email, discount = 0, onClose }: {
  purchase: Purchase; email: string | null; discount?: number; onClose(): void;
}) {
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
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
      <Card className="cab-empty">
        <span className="cab-dot is-accent is-big"><Icon name="check" /></span>
        <h2>Готово</h2><p>Оплата не нужна: подписка уже оформлена.</p>
        <Btn tone="primary" onClick={onClose}>В кабинет</Btn>
      </Card>
    );
  }
  if (!plans) return <Loading label="Загружаем тарифы…" blocks={3} />;
  const currency = method?.currency ?? methods[0]?.currency;
  // A single plan leaves nothing to choose, so its terms open at once.
  const plan = plans.find(item => item.id === picked) ?? (plans.length === 1 ? plans[0] : null);
  if (!plan) {
    return (
      <div className="cab-stack">
        <FormMessage text={error} />
        {plans.length === 0 && !error ? <Card><p>Подходящих тарифов сейчас нет.</p><Btn onClick={onClose}>В кабинет</Btn></Card> : null}
        {plans.map(item => {
          const from = fromPrice(item, currency);
          return (
            <section key={item.id} className="cab-card cab-plan" aria-label={item.name}>
              <div className="cab-plan__about">
                <h2><Icon name="bolt" />{item.name}{item.badge && badges[item.badge] ? <em>{badges[item.badge]}</em> : null}</h2>
                {item.description ? <p className="cab-pre">{item.description}</p> : null}
                <PlanFacts plan={item} />
              </div>
              <div className="cab-plan__price">
                {item.discount_percent ? <span className="cab-badge">−{item.discount_percent}%</span> : null}
                <strong>{from.text}</strong>{from.hint ? <small>{from.hint}</small> : null}
              </div>
              <Btn aria-label={`Выбрать ${item.name}`} onClick={() => setPicked(item.id)}>Выбрать</Btn>
            </section>
          );
        })}
      </div>
    );
  }
  // How much cheaper a month of a longer term is than a month of the shortest one.
  const base = plan.durations.filter(row => row.days >= 30).sort((a, b) => a.days - b.days)[0];
  const baseMonth = base ? payable(priceIn(base, currency)) / months(base.days) : 0;
  const total = offer ? Number(offer.quote.final_price) : 0;
  const credit = offer ? Number(offer.quote.change_credit) : 0;
  const saved = offer ? Math.round((Number(offer.quote.base_price) - credit - total) * 100) / 100 : 0;
  const missingEmail = Boolean(method?.requires_email && total > 0 && !receiptEmail.trim());
  return (
    <div className="cab-stack" aria-busy={busy}>
      <section className="cab-card cab-plan is-chosen" aria-label="Выбранный тариф">
        <div className="cab-plan__about"><h2><Icon name="bolt" />{plan.name}</h2><PlanFacts plan={plan} /></div>
        {plans.length > 1 ? <Btn className="is-small" disabled={busy && Boolean(offer)}
          onClick={() => { request.current += 1; setPicked(null); setTerm(null); setOffer(null); setError(""); setBusy(false); }}>Другой тариф</Btn> : null}
      </section>
      <fieldset className="cab-choice">
        <legend>Выберите длительность подписки</legend>
        <div className="cab-choice__grid">
          {plan.durations.map(row => {
            const shown = priceIn(row, currency);
            const month = row.days >= 30 ? payable(shown) / months(row.days) : 0;
            const cheaper = baseMonth && month ? Math.round((1 - month / baseMonth) * 100) : 0;
            return (
              <label key={row.days} className="cab-option">
                <input type="radio" name="term" disabled={busy && !offer} checked={term?.plan.id === plan.id && term.days === row.days} onChange={() => pickTerm(plan, row.days)} />
                <span>{period(row.days)}{cheaper > 0 ? <span className="cab-badge">−{cheaper}%</span> : null}</span>
                <strong>{money(payable(shown), shown.currency)}{shown.discounted_price ? <s>{money(shown.price, shown.currency)}</s> : null}</strong>
                {month && months(row.days) > 1 ? <small>{money(Math.round(month), shown.currency)} в месяц</small> : null}
              </label>
            );
          })}
        </div>
      </fieldset>
      {plan.discount_percent ? <p className="cab-note"><Icon name="tag" />Действует акция на тариф −{plan.discount_percent}%{plan.discount_ends_at ? ` до ${dateText(plan.discount_ends_at)}` : ""}</p> : null}
      {discount > 0 && !offer ? <p className="cab-note"><Icon name="percentage" />Ваша скидка {discount}% будет учтена в итоге</p> : null}
      {term && available.length === 0 ? <p className="cab-note">Для этого срока нет доступного способа оплаты.</p> : null}
      {term && available.length > 0 ? (
        <fieldset className="cab-choice">
          <legend>Способ оплаты</legend>
          <div className="cab-choice__list">
            {available.map(item => (
              <label key={methodKey(item)} className="cab-option is-row">
                <input type="radio" name="method" disabled={busy && !offer} checked={method !== null && methodKey(method) === methodKey(item)}
                  onChange={() => { setMethod(item); setError(""); void price(term, item); }} />
                <span className="cab-dot"><Icon name={item.currency === "XTR" ? "star" : "credit-card"} /></span><span>{item.name}</span>
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}
      {offer && term && method ? (
        <Card title="Итого">
          <dl className="cab-facts">
            <div><dt>Тариф</dt><dd>{term.plan.name}, {period(term.days)}</dd></div>
            {saved > 0 || credit > 0 ? <div><dt>Цена</dt><dd>{money(offer.quote.base_price, offer.quote.currency)}</dd></div> : null}
            {credit > 0 ? <div><dt>Остаток текущей подписки</dt><dd>−{money(offer.quote.change_credit, offer.quote.currency)}</dd></div> : null}
            {saved > 0 ? <div><dt>Скидка</dt><dd>−{money(saved, offer.quote.currency)}</dd></div> : null}
            {offer.quote.change_credit_days > 0 ? <div><dt>Добавим за остаток</dt><dd>{days(offer.quote.change_credit_days)}</dd></div> : null}
            <div className="is-total"><dt>К оплате</dt><dd>{money(offer.quote.final_price, offer.quote.currency)}</dd></div>
          </dl>
          {method.requires_email && total > 0 ? (
            <label className="cab-field">E-mail для чека
              <input type="email" required maxLength={255} autoComplete="email" value={receiptEmail} onChange={event => setReceiptEmail(event.currentTarget.value)} /></label>
          ) : null}
        </Card>
      ) : null}
      <FormMessage text={error} />
      {offer ? <Btn tone="primary" className="cab-pay" icon={total > 0 ? "lock" : "check"} busy={busy} disabled={missingEmail} onClick={pay}>
        {total > 0 ? `Оплатить ${money(offer.quote.final_price, offer.quote.currency)}` : "Оформить бесплатно"}</Btn>
        : term && busy ? <p role="status">Считаем итоговую цену…</p> : null}
    </div>
  );
}
