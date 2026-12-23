"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { callV1, dateText, reason } from "./v1-api";
import { Btn, Card, Dialog, FormMessage, Icon, Row, useConfirm } from "./v1-ui";

export type Device = { hwid: string; name: string | null; platform: string | null; os_version?: string | null;
  device_model: string | null; app?: string | null; created_at?: string; last_fetched_at: string };
const root = "/auth/v1/session/subscriptions/devices";

const titleOf = (device: Device) => device.name || device.device_model || device.platform || "Устройство";
const systemOf = (device: Device) => [device.platform, device.os_version].filter(Boolean).join(" ");
function iconOf({ platform }: Device) {
  const system = platform?.toLowerCase() ?? "";
  if (/ios|mac|apple|ipad/u.test(system)) return "apple";
  if (system.includes("android")) return "android";
  return system.includes("windows") ? "microsoft" : "desktop";
}

function DeviceDialog({ device, subscriptionId, canRemove, onClose, onChanged }: {
  device: Device; subscriptionId: number; canRemove: boolean; onClose(): void; onChanged(): Promise<unknown>;
}) {
  const [name, setName] = useState(titleOf(device));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ask, question] = useConfirm();
  async function send(path: string, body: Record<string, unknown>) {
    setBusy(true); setError("");
    const result = await callV1<{ code?: string }>(root + path, { subscription_id: subscriptionId, hwid: device.hwid, ...body });
    if (result.status === 204) { await onChanged(); onClose(); return; }
    setBusy(false);
    setError(reason(result.data?.code));
  }
  const rename = (event: FormEvent) => { event.preventDefault(); void send("/rename", { name: name.trim() }); };
  async function remove() {
    if (await ask({ title: `Отключить «${titleOf(device)}»?`, action: "Отключить", danger: true,
      text: "Чтобы вернуть устройство, подписку придётся добавить на нём заново." })) await send("/remove", {});
  }
  const facts = [["Модель", device.device_model], ["Система", systemOf(device)], ["Приложение", device.app],
    ["Подключено", device.created_at ? dateText(device.created_at) : null], ["Последний вход", dateText(device.last_fetched_at)]];
  return (
    <Dialog title={titleOf(device)} icon={iconOf(device)} onClose={onClose}>
      <dl className="cab-facts">{facts.map(([label, value]) => value ? <div key={label}><dt>{label}</dt><dd>{value}</dd></div> : null)}</dl>
      <form className="cab-inline" onSubmit={rename}>
        <label className="cab-field">Название<input value={name} required maxLength={64} onChange={event => setName(event.currentTarget.value)} /></label>
        <Btn type="submit" tone="accent" disabled={busy || !name.trim() || name.trim() === titleOf(device)}>Сохранить</Btn>
      </form>
      <FormMessage text={error} />
      {canRemove ? <Btn tone="danger" icon="trash" busy={busy} onClick={remove}>Отключить устройство</Btn> : null}
      {question}
    </Dialog>
  );
}

export function V1Devices({ subscriptionId, limit, canRemove, canClear, keepsLink = false, onCount }: {
  subscriptionId: number; limit: number; canRemove: boolean; canClear: boolean; keepsLink?: boolean; onCount(count: number): void;
}) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [open, setOpen] = useState<Device | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ask, question] = useConfirm();
  const count = useRef(onCount);
  useEffect(() => { count.current = onCount; });

  const load = useCallback(async () => {
    const result = await callV1<{ items: Device[] }>(`${root}?subscription_id=${subscriptionId}`, null);
    if (result.status === 200 && result.data) { setDevices(result.data.items); setError(""); count.current(result.data.items.length); }
    else setError("Не удалось загрузить устройства.");
  }, [subscriptionId]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void load(); }, [load]);

  async function clear() {
    if (!await ask({ title: "Отключить все устройства?", action: "Отключить все", danger: true,
      text: keepsLink ? "Места освободятся. Ссылка останется прежней, поэтому устройства смогут подключиться снова."
        : "Доступ пропадёт на каждом из них, пока вы не добавите подписку заново." })) return;
    setBusy(true);
    const result = await callV1<{ code?: string }>(root + "/clear", { subscription_id: subscriptionId });
    setBusy(false);
    if (result.status === 204) await load();
    else setError(reason(result.data?.code));
  }
  const free = limit ? limit - (devices?.length ?? 0) : null;
  return (
    <Card title={`Устройства${devices ? ` · ${devices.length} из ${limit || "∞"}` : ""}`} className="cab-list"
      action={canClear && devices && devices.length > 1 ? <Btn className="is-small" busy={busy} onClick={clear}>Отключить все</Btn> : null}>
      <FormMessage text={error} />
      {error && !devices ? <Btn icon="refresh" onClick={() => void load()}>Повторить</Btn> : null}
      {!devices && !error ? <p role="status">Загружаем устройства…</p> : null}
      {devices ? (
        <ul>
          {devices.map(device => <Row key={device.hwid} icon={<Icon name={iconOf(device)} />} title={titleOf(device)}
            hint={[systemOf(device), device.app, dateText(device.last_fetched_at)].filter(Boolean).join(" · ")} onClick={() => setOpen(device)} />)}
          {free === null || free > 0 ? <li className="cab-row is-muted"><div className="cab-row__main"><span className="cab-dot"><Icon name="plus" /></span>
            <span className="cab-row__text"><span>{devices.length ? "Можно подключить ещё" : "Подключённых устройств пока нет"}{devices.length && free !== null ? `: ${free}` : ""}</span></span></div></li> : null}
        </ul>
      ) : null}
      {open ? <DeviceDialog device={open} subscriptionId={subscriptionId} canRemove={canRemove} onClose={() => setOpen(null)} onChanged={load} /> : null}
      {question}
    </Card>
  );
}
