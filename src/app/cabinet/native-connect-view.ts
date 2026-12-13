export type ConnectionRow = {
  id: number;
  status: "ACTIVE" | "LIMITED" | "EXPIRED" | "DISABLED" | "DELETED";
  expireAt: string;
  limits?: { traffic: number; devices: number };
};

const statuses = ["ACTIVE", "LIMITED", "EXPIRED", "DISABLED", "DELETED"] as const;

const isLimit = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647;

export function decodeOwnedConnectionRows(value: unknown, includeLimits = false): ConnectionRow[] | null {
  if (!value || typeof value !== "object" || !("items" in value) || !("total" in value)
    || !Array.isArray(value.items) || value.items.length > 100 || value.items.length !== value.total) return null;
  const rows: ConnectionRow[] = [];
  const seen = new Set<number>();
  for (const row of value.items as unknown[]) {
    if (!row || typeof row !== "object" || !("id" in row) || !("status" in row) || !("expire_at" in row)
      || typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id < 1 || seen.has(row.id)
      || !statuses.includes(row.status as ConnectionRow["status"]) || typeof row.expire_at !== "string"
      || row.expire_at.length > 40 || !Number.isFinite(Date.parse(row.expire_at))) return null;
    seen.add(row.id);
    const base = { id: row.id, status: row.status as ConnectionRow["status"], expireAt: row.expire_at };
    if (!includeLimits) { rows.push(base); continue; }
    if (!("effective_traffic_limit" in row) || !isLimit(row.effective_traffic_limit)
      || !("effective_device_limit" in row) || !isLimit(row.effective_device_limit)) return null;
    rows.push({ ...base, limits: { traffic: row.effective_traffic_limit, devices: row.effective_device_limit } });
  }
  return rows;
}

export function decodeConnectionDestination(value: unknown): string | null {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1 || !("url" in value)
    || typeof value.url !== "string" || value.url.length > 2048 || !/^https:\/\//u.test(value.url)
    || /[\u0000-\u0020\u007f\\#]/u.test(value.url)) return null;
  try {
    const url = new URL(value.url);
    // Browser defense in depth; the server controls the subscribed origin allowlist.
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function selectableConnection(row: ConnectionRow, now: number): boolean {
  return row.status === "ACTIVE" && Date.parse(row.expireAt) > now;
}
