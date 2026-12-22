"use client";

import { useEffect, useState } from "react";

import { callV1 } from "./v1-api";

const texts: Record<string, string> = {
  wait: "Проверяем оплату. Обычно это занимает меньше минуты.",
  PAID: "Оплата получена. Подписка обновится в течение минуты.",
  CANCELED: "Заказ отменён. Если вы всё-таки оплатили, подписка появится, как только платёж подтвердится.",
  FAILED: "Оплата не прошла. Деньги не списаны или вернутся автоматически.",
  REFUNDED: "Платёж возвращён.",
  slow: "Подтверждения пока нет. Если вы оплатили, подписка обновится сама: второй раз платить не нужно.",
  unknown: "Не нашли этот заказ в вашем аккаунте. Проверьте список платежей в кабинете.",
};

export function V1PaymentResult({ orderId }: { orderId: number }) {
  const [state, setState] = useState("wait");
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();
    const check = async () => {
      const result = await callV1<{ status: string }>("/auth/v1/session/transactions/status", { transaction_id: orderId });
      if (stopped || result.status === 401) return;
      if (result.status === 404) return setState("unknown");
      if (result.data && result.data.status !== "PENDING") return setState(result.data.status);
      if (Date.now() - started > 120_000) return setState("slow");
      timer = setTimeout(check, 3000);
    };
    void check();
    return () => { stopped = true; clearTimeout(timer); };
  }, [orderId]);
  return (
    <div className="flex flex-column gap-3 text-center">
      <p className="m-0 line-height-3" role="status">{texts[state] ?? texts.slow}</p>
      <a className="p-button justify-content-center no-underline" href="/cabinet">В кабинет</a>
    </div>
  );
}
