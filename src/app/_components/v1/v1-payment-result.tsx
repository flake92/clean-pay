"use client";

import { useEffect, useState } from "react";

import { PaymentCelebration } from "@/frontend/components/payment-celebration";
import { callV1 } from "./v1-api";
import { buttonClass, Icon } from "./v1-ui";

const texts: Record<string, { title: string; text: string; icon: string; tone?: string }> = {
  wait: { title: "Проверяем оплату", text: "Обычно это занимает меньше минуты.", icon: "spin pi-spinner" },
  PAID: { title: "Оплата получена", text: "Подписка обновится в течение минуты.", icon: "check", tone: "good" },
  CANCELED: { title: "Заказ отменён", text: "Если вы всё-таки оплатили, подписка появится, как только платёж подтвердится.", icon: "ban", tone: "warning" },
  FAILED: { title: "Оплата не прошла", text: "Деньги не списаны или вернутся автоматически.", icon: "times", tone: "bad" },
  REFUNDED: { title: "Платёж возвращён", text: "Деньги вернутся тем же способом, каким вы платили.", icon: "undo", tone: "warning" },
  slow: { title: "Подтверждения пока нет", text: "Если вы оплатили, подписка обновится сама: второй раз платить не нужно.", icon: "clock", tone: "warning" },
  unknown: { title: "Заказ не найден", text: "В вашем аккаунте его нет. Проверьте список платежей в профиле.", icon: "question", tone: "warning" },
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
  const shown = texts[state] ?? texts.slow;
  return (
    <section className="cab-hero">
      {state === "PAID" ? <PaymentCelebration /> : null}
      <span className="cab-rings is-big" data-tone={shown.tone}><Icon name={shown.icon} /></span>
      <div role="status"><h2>{shown.title}</h2><p>{shown.text}</p></div>
      <div className="cab-hero__buttons">
        <a className={buttonClass("primary")} href={state === "PAID" ? "/connect" : "/cabinet"}>{state === "PAID" ? "Подключить устройство" : "В кабинет"}</a>
        {state === "PAID" ? <a className={buttonClass()} href="/cabinet">В кабинет</a> : ["FAILED", "CANCELED"].includes(state) ? <a className={buttonClass()} href="/tariffs">Попробовать ещё раз</a>
          : state === "unknown" ? <a className={buttonClass()} href="/profile/payments">Платежи</a> : null}
      </div>
    </section>
  );
}
