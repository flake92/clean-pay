import { dateText, days } from "./v1-api";
import type { Overview, ReferralProgram, Subscription } from "./v1-store";

const hour = 3_600_000;
const gigabyte = 1024 ** 3;
export const gigabytes = (value: number) => `${value.toLocaleString("ru-RU", { maximumFractionDigits: 1 })} ГБ`;

export const isUsable = (item: Subscription) => item.status === "ACTIVE" && !item.paused_by_channel_leave && !item.held;

export function timeLeft(item: Subscription, now = Date.now()) {
  if (item.is_unlimited) return "без срока";
  const left = Date.parse(item.expire_at) - now;
  if (left <= 0) return "закончилась";
  if (left >= 24 * hour) return days(Math.floor(left / (24 * hour)));
  return left >= hour ? `${Math.floor(left / hour)} ч` : `${Math.max(1, Math.floor(left / 60_000))} мин`;
}

/** Whole traffic of the period, in GB. A limit of 0 is unlimited; used is null while the panel does not answer. */
export function traffic(item: Subscription) {
  const used = typeof item.used_traffic === "number" ? item.used_traffic / gigabyte : null;
  const limit = item.effective_traffic_limit || null;
  const left = limit !== null && used !== null ? Math.max(0, limit - used) : null;
  return { used, limit, left, percent: limit !== null && left !== null ? Math.round(left / limit * 100) : null };
}

const holdReasons: Record<string, string> = {
  SHARING: "Доступом пользуются другие люди", TORRENT: "Через VPN скачивали торренты", ABUSE: "Нарушены правила сервиса",
  PAYMENT_REVIEW: "Проверяем оплату",
};
export type Notice = { tone: "error" | "warning"; title: string; hint: string; action: "renew" | "buy" | "support" | "channel" };
export function subscriptionNotice(item: Subscription, now = Date.now()): Notice | null {
  const action = item.is_trial ? "buy" : "renew";
  const verb = item.is_trial ? "Оформите подписку" : "Продлите подписку";
  if (item.paused_by_channel_leave) return { tone: "error", title: "Подписка на паузе", hint: "Вернитесь в наш канал, чтобы продолжить", action: "channel" };
  if (item.held) {
    const why = item.hold_comment || holdReasons[item.hold_reason ?? ""];
    return { tone: "error", title: item.hold_until ? `Подписка на паузе до ${dateText(item.hold_until)}` : "Подписка на паузе",
      hint: `${why ? why.replace(/[.\s]+$/u, "") + ". " : ""}Есть вопросы? Напишите в поддержку`, action: "support" };
  }
  if (item.status === "DISABLED") return { tone: "error", title: "Подписка отключена", hint: "Доступ приостановлен, напишите в поддержку", action: "support" };
  if (item.status === "EXPIRED") {
    return { tone: "error", title: `Подписка закончилась ${dateText(item.expire_at)}`, action,
      hint: item.grace_until && Date.parse(item.grace_until) > now ? `Доступ сохранён до ${dateText(item.grace_until)}` : `${verb}, чтобы вернуть доступ` };
  }
  const { percent } = traffic(item);
  if (item.status === "LIMITED" || percent === 0) return { tone: "error", title: "Трафик закончился", hint: `${verb}, чтобы вернуть доступ`, action };
  const left = Date.parse(item.expire_at) - now;
  if (!item.is_unlimited && left < 3 * 24 * hour) {
    return { tone: left < 24 * hour ? "error" : "warning", title: `Подписка закончится через ${timeLeft(item, now)}`,
      hint: `${verb} до ${dateText(item.expire_at)}, чтобы не потерять доступ`, action };
  }
  if (percent !== null && percent <= 10) return { tone: "warning", title: "Заканчивается трафик", hint: `Осталось ${percent}% до конца периода`, action };
  return null;
}

export const discountOf = (profile: Overview["profile"]) =>
  Math.max(profile.personal_discount ?? 0, profile.purchase_discount ?? 0, profile.loyalty_discount ?? 0);

const points = (count: number) => `${count} ${{ one: "балл", few: "балла" }[new Intl.PluralRules("ru-RU").select(count) as "one"] ?? "баллов"}`;
export const rewardText = (type: ReferralProgram["reward_type"], amount: number) => type === "POINTS" ? points(amount) : days(amount);

/** What the program pays for a friend of this level, or null when the level earns nothing. */
export function rewardTerms(program: ReferralProgram, level = 1) {
  const amount = Number(program.reward_amounts[String(level)] ?? 0);
  if (!(amount > 0) || level > program.max_level) return null;
  if (program.reward_strategy === "PERCENT") {
    return program.reward_type === "POINTS" ? `${amount}% от оплаты друга баллами` : `${amount}% от купленных другом дней`;
  }
  return `${rewardText(program.reward_type, amount)} за оплату друга`;
}
