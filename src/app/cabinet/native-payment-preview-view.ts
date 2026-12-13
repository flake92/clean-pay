const labels = {
  PENDING: "Ожидает оплаты", PAID: "Оплачен", FAILED: "Не прошёл",
  CANCELED: "Отменён", REFUNDED: "Возвращён",
} as const;
const currencies = new Set(["USD", "RUB", "XTR"]);
const purchases = { NEW: "Покупка", RENEW: "Продление", CHANGE: "Смена тарифа" } as const;

export type NativePaymentPreview = {
  rows: { id: number; status: string; amount: string; currency: string; purchase: string; date: string | null }[];
  total: number;
};

const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const own = <T extends object>(value: T, key: unknown): key is keyof T =>
  typeof key === "string" && Object.prototype.hasOwnProperty.call(value, key);

// First page only; lack of archive data cannot be interpreted as no legacy payments.
export function decodeNativePaymentPreview(value: unknown): NativePaymentPreview | null {
  if (!record(value) || !Array.isArray(value.items) || value.page !== 1 || value.page_size !== 20
    || typeof value.total !== "number" || !Number.isSafeInteger(value.total) || value.total < 0
    || value.items.length !== Math.min(value.total, 20)) return null;
  const rows: NativePaymentPreview["rows"] = [], seen = new Set<number>();
  for (const item of value.items) {
    if (!record(item) || typeof item.id !== "number" || !Number.isSafeInteger(item.id)
      || item.id < 1 || seen.has(item.id)
      || !own(labels, item.status) || !own(purchases, item.purchase_type)
      || typeof item.final_price !== "string" || !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(item.final_price)
      || item.final_price.length > 48 || typeof item.currency !== "string" || !currencies.has(item.currency)
      || !(item.created_at === null || (typeof item.created_at === "string" &&
        item.created_at.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(item.created_at) &&
        Number.isFinite(Date.parse(item.created_at))))) return null;
    seen.add(item.id);
    // Amount is kept exactly as supplied by the already validated read-only facade.
    rows.push({ id:item.id, status:labels[item.status], amount:item.final_price, currency:item.currency,
      purchase:purchases[item.purchase_type], date:item.created_at?.slice(0,10) ?? null });
  }
  return { rows, total:value.total };
}
