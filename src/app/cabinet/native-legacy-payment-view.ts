type LegacyRow = {
  source: "legacy";
  status: string;
  kind: string;
  currency: string;
  amount: string;
  createdAt: string;
};
export type LegacyPaymentPreview = { complete: boolean; items: LegacyRow[] };
const statuses = new Set(["PENDING", "COMPLETED", "FAILED", "CANCELED", "REFUNDED"]);
const kinds = new Set(["NEW", "RENEW", "CHANGE", "GIFT"]);
const currencies = new Set(["RUB", "XTR", "USD"]);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const keys = (value: Record<string, unknown>, expected: string) => Object.keys(value).sort().join(",") === expected;

export function decodeLegacyPaymentPreview(value: unknown): LegacyPaymentPreview | null {
  if (!record(value) || !keys(value, "complete,items,status") || value.status !== "read-only"
    || typeof value.complete !== "boolean" || !Array.isArray(value.items) || value.items.length > 20
    || (!value.complete && value.items.length !== 20)) return null;
  const items: LegacyRow[] = [];
  for (const item of value.items) {
    if (!record(item) || !keys(item, "amount,createdAt,currency,kind,source,status") || item.source !== "legacy"
      || typeof item.status !== "string" || !statuses.has(item.status)
      || typeof item.kind !== "string" || !kinds.has(item.kind)
      || typeof item.currency !== "string" || !currencies.has(item.currency)
      || typeof item.amount !== "string" || !/^\d{1,8}\.\d{2}$/u.test(item.amount)
      || typeof item.createdAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(item.createdAt)) return null;
    items.push({source: "legacy", status: item.status, kind: item.kind, currency: item.currency, amount: item.amount, createdAt: item.createdAt});
  }
  return { complete: value.complete, items };
}
