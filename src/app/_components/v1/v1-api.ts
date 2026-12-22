export type Json = Record<string, unknown>;
export type ApiResult<T> = { status: number; data: T | null };

/** Same-origin JSON POST. A lost session always leads back to the sign-in page. */
export async function callV1<T>(path: string, body: Json | null = {}, timeoutMs = 20_000): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      ...(body === null ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch { return { status: 0, data: null }; }
  if (response.status === 401) {
    // "ended" keeps the sign-in page from sending a refused session straight back.
    const here = window.location.pathname + window.location.search;
    window.location.assign("/login?ended=1&redirect_to=" + encodeURIComponent(here));
  }
  try {
    return { status: response.status, data: response.headers.get("content-type")?.includes("application/json")
      ? await response.json() as T : null };
  } catch { return { status: response.status, data: null }; }
}

export function money(value: string | number, currency: string) {
  const amount = Number(value);
  if (currency === "XTR") return `${amount} ⭐`;
  return new Intl.NumberFormat("ru-RU", { style: "currency", currency,
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2, maximumFractionDigits: 2 }).format(amount);
}

export function period(days: number) {
  if (days === 0) return "без срока";
  const form = new Intl.PluralRules("ru-RU").select(days);
  return `${days} ${form === "one" ? "день" : form === "few" ? "дня" : "дней"}`;
}

export const dateText = (value: string) => new Intl.DateTimeFormat("ru-RU", { dateStyle: "long" }).format(new Date(value));

const reasons: Record<string, string> = {
  session_ended: "Сессия закончилась. Войдите снова.",
  in_progress: "Предыдущий заказ ещё создаётся. Подождите минуту и повторите.",
  operation_reused: "Условия заказа изменились. Проверьте цену и повторите.",
  price_changed: "Цена изменилась. Мы показали новую: проверьте её и повторите.",
  email_required: "Для чека нужен действующий e-mail. Проверьте адрес и повторите.",
  payments_disabled: "Оплата временно отключена.",
  limit_reached: "Достигнут предел числа подписок.",
  plan_unavailable: "Этот тариф сейчас недоступен.",
  method_unavailable: "Этот способ оплаты сейчас недоступен. Выберите другой.",
  recurring_only: "Этот способ требует автоплатежа. Выберите другой.",
  rejected: "Магазин не принял заказ с такими условиями.",
  rate_limited: "Слишком много попыток. Подождите минуту.",
  provider_unavailable: "Платёжная система не ответила. Деньги не списаны, попробуйте ещё раз.",
  check_subscriptions: "Не удалось узнать результат. Проверьте список подписок: она могла уже появиться.",
  PROMOCODE_NOT_FOUND: "Такого кода нет.",
  PROMOCODE_EXPIRED: "Срок действия кода истёк.",
  PROMOCODE_ALREADY_ACTIVATED: "Вы уже использовали этот код.",
  PROMOCODE_LIMIT_REACHED: "Код уже использован.",
  PROMOCODE_NEW_USERS_ONLY: "Код только для новых клиентов.",
  PROMOCODE_EXISTING_USERS_ONLY: "Код только для действующих клиентов.",
  TARGET_SUBSCRIPTION_REQUIRED: "Выберите подписку, к которой применить код.",
  TARGET_SUBSCRIPTION_NOT_ACTIVE: "Код можно применить только к активной подписке.",
  SUBSCRIPTION_LIMIT_REACHED: "Достигнут предел числа подписок.",
  PLAN_NOT_AVAILABLE: "Тариф из этого кода сейчас недоступен. Напишите в поддержку.",
  RATE_LIMITED: "Слишком много попыток. Подождите минуту.",
};
export const reason = (code: string | undefined) => (code && reasons[code]) || "Не получилось. Попробуйте ещё раз чуть позже.";
