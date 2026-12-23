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

const counted = (count: number, one: string, few: string, many: string) => {
  const form = new Intl.PluralRules("ru-RU").select(count);
  return `${count} ${form === "one" ? one : form === "few" ? few : many}`;
};

export const days = (count: number) => counted(count, "день", "дня", "дней");

/** A plan's term as RemnaShop 1.2 counts it: 30 days are one calendar month, 365 one year. */
export function period(length: number) {
  if (length === 0) return "без срока";
  if (length % 365 === 0) return counted(length / 365, "год", "года", "лет");
  if (length % 30 === 0) return counted(length / 30, "месяц", "месяца", "месяцев");
  return days(length);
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
  MERGE_IDENTITY_CONFLICT: "К аккаунту уже привязан другой такой способ входа. Сначала отвяжите его.",
  MERGE_ACCOUNT_BLOCKED: "Другой аккаунт заблокирован. Напишите в поддержку.",
  MERGE_ACCOUNT_PRIVILEGED: "Аккаунт сотрудника объединить нельзя.",
  MERGE_TOKEN_INVALID: "Время на объединение вышло. Привяжите способ входа ещё раз.",
  LAST_SIGN_IN_METHOD: "Это единственный способ входа. Сначала привяжите другой.",
  IDENTITY_BLACKLISTED: "Этот способ входа заблокирован. Напишите в поддержку.",
  EMAIL_CODE_INVALID: "Код не подошёл. Проверьте цифры и введите ещё раз.",
  EMAIL_CODE_EXPIRED: "Код устарел. Отмените и запросите новый.",
  EMAIL_DOMAIN_NOT_ALLOWED: "Адреса этого почтового сервиса не принимаются.",
  CABINET_EMAIL_DISABLED: "Вход по e-mail сейчас отключён.",
  CABINET_TELEGRAM_DISABLED: "Вход через Telegram сейчас отключён.",
  DEEPLINK_EXPIRED: "Привязка не подтверждена вовремя. Попробуйте ещё раз.",
  DEEPLINK_DECLINED: "Привязка отклонена в Telegram.",
  NAME_INVALID: "В имени должны быть буквы или цифры.",
  PUSH_ENDPOINT_NOT_ALLOWED: "Этот браузер использует неподдерживаемый сервис уведомлений.",
  PERMISSION_DENIED: "Сотрудники меняют это в панели управления магазина.",
  REFERRAL_INVITE_LIMIT: "Сначала дождитесь, пока друг воспользуется одной из ссылок или её срок закончится.",
  REFERRAL_INVITES_DISABLED: "Одноразовые ссылки больше не используются. Обновите страницу.",
  SAVED_METHOD_NOT_FOUND: "Этот способ оплаты уже удалён.",
  SAVED_METHOD_CHARGING: "Сейчас по нему идёт оплата. Попробуйте через несколько минут.",
  RATE_LIMITED: "Слишком много попыток. Подождите минуту.",
};
export const reason = (code: string | undefined) => (code && reasons[code]) || "Не получилось. Попробуйте ещё раз чуть позже.";
