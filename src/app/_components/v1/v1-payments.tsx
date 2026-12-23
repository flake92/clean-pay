"use client";

import { useCallback, useEffect, useState } from "react";

import { paymentGatewayLabel } from "@/frontend/lib/payment-gateway";
import { callV1, dateText, money, period, reason } from "./v1-api";
import { Btn, Card, FormMessage, Icon, Loading, Row, useConfirm } from "./v1-ui";

type Order = { id: number; status: "PENDING" | "PAID" | "FAILED" | "CANCELED" | "REFUNDED"; final_price: string; currency: string;
  purchase_type: "NEW" | "RENEW" | "CHANGE"; plan_name: string; duration_days: number; created_at: string | null; gateway_type?: string | null };
const statuses = { PENDING: "ожидает оплаты", PAID: "оплачен", FAILED: "не прошёл", CANCELED: "отменён", REFUNDED: "возвращён" };
const types = { NEW: "Покупка", RENEW: "Продление", CHANGE: "Смена тарифа" };
const icons = { PENDING: "clock", PAID: "check", FAILED: "times", CANCELED: "ban", REFUNDED: "undo" };

type SavedMethod = { id: number; kind: string | null; last4: string | null; expiry_month: number | null; expiry_year: number | null; auto_renew_subscription_ids: number[] };
const kinds: Record<string, string> = { BANK_CARD: "Банковская карта", SBP: "СБП", SBERPAY: "SberPay", TPAY: "T-Pay", ALFA_PAY: "Alfa Pay", YOO_MONEY: "ЮMoney" };

/** What the payment system remembered for auto-renewal. Shown only to those who have something to remove. */
export function SavedMethods() {
  const [methods, setMethods] = useState<SavedMethod[]>([]);
  const [busy, setBusy] = useState(0);
  const [error, setError] = useState("");
  const [ask, question] = useConfirm();
  const load = useCallback(async () => {
    const { data } = await callV1<{ items: SavedMethod[] }>("/auth/v1/session/saved-methods");
    if (data) setMethods(data.items);
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void load(); }, [load]);
  if (!methods.length) return null;
  const titleOf = (item: SavedMethod) => `${kinds[item.kind ?? ""] ?? "Способ оплаты"}${item.last4 ? ` •• ${item.last4}` : ""}`;
  async function remove(item: SavedMethod) {
    if (!await ask({ title: `Удалить «${titleOf(item)}»?`, action: "Удалить", danger: true, text: item.auto_renew_subscription_ids.length
      ? "Автопродление, которое на нём держится, выключится. Подписка проработает до конца оплаченного срока." : "При следующей оплате данные придётся ввести заново." })) return;
    setBusy(item.id); setError("");
    const result = await callV1<{ code?: string }>("/auth/v1/session/saved-methods/remove", { id: item.id });
    await load();
    if (result.status !== 204) setError(reason(result.data?.code));
    setBusy(0);
  }
  return (
    <Card title="Сохранённые способы оплаты" className="cab-list">
      <ul>{methods.map(item => <Row key={item.id} icon={<Icon name="credit-card" />} title={titleOf(item)}
        hint={[item.expiry_month && item.expiry_year ? `до ${String(item.expiry_month).padStart(2, "0")}/${String(item.expiry_year).slice(-2)}` : null,
          item.auto_renew_subscription_ids.length ? "используется для автопродления" : null].filter(Boolean).join(" · ")}
        action={<Btn tone="danger" className="is-small" busy={busy === item.id} disabled={busy !== 0} aria-label={`Удалить: ${titleOf(item)}`} onClick={() => remove(item)}>Удалить</Btn>} />)}</ul>
      <FormMessage text={error} />{question}
    </Card>
  );
}

export function V1Payments() {
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [total, setTotal] = useState(0);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async (page: number) => {
    const { data } = await callV1<{ items: Order[]; total: number }>("/auth/v1/session/payments", { page });
    setFailed(!data); setBusy(false);
    if (!data) return;
    setTotal(data.total);
    // A payment made meanwhile shifts the pages, so a repeated one is dropped.
    setOrders(value => page === 1 ? data.items : [...value ?? [], ...data.items.filter(item => !value?.some(row => row.id === item.id))]);
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void load(1); }, [load]);
  if (!orders) {
    return failed ? <Card title="Платежи временно недоступны"><Btn icon="refresh" onClick={() => void load(1)}>Повторить</Btn></Card>
      : <Loading label="Загружаем платежи…" blocks={2} />;
  }
  return (
    <Card className="cab-list">
      {orders.length === 0 ? <div className="cab-empty"><span className="cab-dot is-big"><Icon name="receipt" /></span><p>Платежей пока нет.</p></div> : null}
      <ul className="cab-payments">{orders.map(order => (
        <Row key={order.id} icon={<span data-status={order.status}><Icon name={icons[order.status]} /></span>}
          title={`${order.plan_name} · ${period(order.duration_days)}`}
          hint={<>{types[order.purchase_type]}, {statuses[order.status]}{order.created_at ? <><br />{dateText(order.created_at)}</> : null}<br />
            {[order.gateway_type ? paymentGatewayLabel(order.gateway_type) : null, `№\u00a0${order.id}`].filter(Boolean).join(" · ")}</>}
          action={<b>{Number(order.final_price) > 0 ? money(order.final_price, order.currency) : "Бесплатно"}</b>} />
      ))}</ul>
      {failed ? <FormMessage text="Не удалось загрузить следующую страницу." /> : null}
      {orders.length < total ? <Btn busy={busy} onClick={() => { setBusy(true); void load(Math.floor(orders.length / 20) + 1); }}>Показать ещё</Btn> : null}
    </Card>
  );
}
