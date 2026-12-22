"use client";

import { useRef, useState } from "react";

export const nativeFixtureCheckoutPath = "/cabinet/checkout/rehearsal";
type Selection = { planId: number; durationDays: number; amountMinor: number };
type CheckoutState = { kind: "idle" | "sending" | "held" | "quote-changed" | "signed-out" | "unavailable" }
  | { kind: "confirmed"; orderId: number };

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const scope = /^[a-f0-9]{32}$/u;
const pos = (x: number, max = 2147483647) => Number.isSafeInteger(x) && x > 0 && x <= max;

function operationKey(sessionScope: string, selection: Selection) {
  return `cleanpay:fixture-order:${sessionScope}:${selection.planId}:${selection.durationDays}:${selection.amountMinor}`;
}

function reserveKey(sessionScope: string, selection: Selection) {
  const key = operationKey(sessionScope, selection);
  const old = sessionStorage.getItem(key);
  if (old !== null) return uuid.test(old) ? old : null;
  const next = crypto.randomUUID();
  sessionStorage.setItem(key, next);
  return sessionStorage.getItem(key) === next ? next : null;
}

function safeReply(value: unknown): {outcome: unknown; order_id?: unknown} | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "outcome")) return null;
  return value as {outcome: unknown; order_id?: unknown};
}

function amountText(amountMinor: number) {
  const minor = BigInt(amountMinor);
  return `${minor / 100n}.${String(minor % 100n).padStart(2, "0")} ₽`;
}

/** Fixture-only UI. Do not mount in normal cabinet; no link to pay a real provider. */
export function NativeCheckoutFixturePanel({ enabled, sessionScope, selection }: {
  enabled: boolean;
  // Irreversible opaque preview scope issued by the server, not a user id or a session cookie.
  sessionScope: string;
  selection: Selection;
}) {
  if (!enabled || !scope.test(sessionScope) || !pos(selection.planId) || !pos(selection.durationDays)
    || !pos(selection.amountMinor, Number.MAX_SAFE_INTEGER)) return null;

  return <NativeCheckoutFixtureControls key={operationKey(sessionScope, selection)}
    sessionScope={sessionScope} selection={selection} />;
}

function NativeCheckoutFixtureControls({ sessionScope, selection }: { sessionScope: string; selection: Selection }) {
  const [state, setState] = useState<CheckoutState>({ kind: "idle" });
  const busy = useRef(false);

  async function submit() {
    if (busy.current || state.kind === "confirmed" || state.kind === "signed-out" || state.kind === "quote-changed") return;
    busy.current = true;
    try {
      const operationId = reserveKey(sessionScope, selection);
      if (!operationId) { setState({ kind: "unavailable" }); return; }
      setState({ kind: "sending" });
      const response = await fetch(nativeFixtureCheckoutPath, {
        method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operation_id: operationId, plan_id: selection.planId,
          duration_days: selection.durationDays, approved_price_minor: selection.amountMinor }),
      });
      if (response.status === 401) { setState({ kind: "signed-out" }); return; }
      if (response.status === 404 || response.status === 403) { setState({ kind: "unavailable" }); return; }
      const result = safeReply(await response.json());
      if ((response.status === 200 || response.status === 201) && result?.outcome === "order_confirmed"
        && typeof result.order_id === "number" && pos(result.order_id, Number.MAX_SAFE_INTEGER)) {
        setState({ kind: "confirmed", orderId: result.order_id });
      } else if (response.status === 409 && result?.outcome === "price_changed") {
        setState({ kind: "quote-changed" });
      } else {
        setState({ kind: "held" });
      }
    } catch {
      setState({ kind: "held" });
    } finally { busy.current = false; }
  }

  return <section aria-label="Тестовое оформление">
    <p>Тестовый заказ. Списания не будет. Сумма: {amountText(selection.amountMinor)}.</p>
    {state.kind === "confirmed" ? <p role="status">Тестовый заказ №{state.orderId} оформлен.</p> : null}
    {state.kind === "quote-changed" ? <p role="status">Цена изменилась. Получите новый расчёт.</p> : null}
    {state.kind === "signed-out" ? <p role="status">Сессия завершена. Войдите снова.</p> : null}
    {state.kind === "unavailable" ? <p role="status">Тестовое оформление недоступно.</p> : null}
    {state.kind === "held" ? <p role="status">Результат уточняется. Можно проверить тот же заказ.</p> : null}
    {state.kind === "idle" || state.kind === "sending" || state.kind === "held"
      ? <button type="button" disabled={state.kind === "sending"} onClick={() => void submit()}>
        {state.kind === "held" ? "Проверить тот же заказ" : "Оформить тестовый заказ"}
      </button> : null}
  </section>;
}
