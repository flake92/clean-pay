export type NativeDevice = { label: string; detail: string };

export function decodeNativeDevices(value: unknown): NativeDevice[] | null {
  if (!value || typeof value !== "object" || !("items" in value) || !("total" in value)
    || !Array.isArray(value.items) || value.items.length > 100 || value.items.length !== value.total) return null;
  const rows: NativeDevice[] = [];
  for (const raw of value.items as unknown[]) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    const keys = ["name", "platform", "os_version", "device_model", "app"] as const;
    for (const key of keys) {
      const field = row[key];
      if (field !== null && (typeof field !== "string" || field.length > 128 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(field))) return null;
    }
    const label = (row.name as string | null)?.trim() || (row.device_model as string | null)?.trim() || "Устройство";
    const platform = [row.platform, row.os_version].filter(x => typeof x === "string" && x.trim()).join(" ");
    const detail = [platform, typeof row.app === "string" ? row.app.trim() : ""].filter(Boolean).join(" · ");
    rows.push({ label, detail });
  }
  return rows;
}
