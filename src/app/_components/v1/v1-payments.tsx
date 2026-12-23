"use client";

import { useCallback, useEffect, useState } from "react";

import { paymentGatewayLabel } from "@/frontend/lib/payment-gateway";
import { callV1, dateText, money, period } from "./v1-api";
import { Btn, Card, FormMessage, Icon, Loading, Row } from "./v1-ui";

type Order = { id: number; status: "PENDING" | "PAID" | "FAILED" | "CANCELED" | "REFUNDED"; final_price: string; currency: string;
  purchase_type: "NEW" | "RENEW" | "CHANGE"; plan_name: string; duration_days: number; created_at: string | null; gateway_type?: string | null };
const statuses = { PENDING: "ожидает оплаты", PAID: "оплачен", FAILED: "не прошёл", CANCELED: "отменён", REFUNDED: "возвращён" };
const types = { NEW: "Покупка", RENEW: "Продление", CHANGE: "Смена тарифа" };
const icons = { PENDING: "clock", PAID: "check", FAILED: "times", CANCELED: "ban", REFUNDED: "undo" };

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
