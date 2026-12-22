"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

import { PushNotificationsCard } from "@/frontend/components/push-notifications-card";
import { Button, InputText } from "@/frontend/components/sakai/form-foundation";
import { releaseDevicePush } from "@/frontend/lib/push-logout";
import { callV1, dateText, money, period, reason } from "./v1-api";
import { V1Account } from "./v1-account";
import { Card } from "./v1-card";
import { FormMessage } from "./v1-message";
import { V1Purchase, type Purchase } from "./v1-purchase";
import { v1Push } from "./v1-push";

type Subscription = {
  id: number; status: string; is_trial: boolean; is_unlimited: boolean; expire_at: string; grace_until?: string | null;
  effective_traffic_limit: number; effective_device_limit: number; used_traffic?: number | null; plan_name: string; plan_id: number;
  paused_by_channel_leave: boolean;
};
type Order = { id: number; status: string; final_price: string; currency: string; purchase_type: string; plan_name: string;
  duration_days: number; created_at: string | null };
type Overview = {
  profile: { email: string | null; name?: string | null }; subscriptions: Subscription[]; orders: Order[] | null;
  referral: { referral_code: string | null; points: string; bonus_days: number } | null;
  trial: { plan_name?: string | null; duration_days?: number | null } | null;
};
type Device = { hwid: string; name: string | null; platform: string | null; device_model: string | null; last_fetched_at: string };

const statuses: Record<string, string> = {
  ACTIVE: "Активна", LIMITED: "Трафик исчерпан", EXPIRED: "Закончилась", DISABLED: "Отключена",
};
const orderStatuses: Record<string, string> = {
  PENDING: "Ожидает оплаты", PAID: "Оплачен", FAILED: "Не выполнен", CANCELED: "Отменён", REFUNDED: "Возвращён",
};
const orderTypes: Record<string, string> = { NEW: "Покупка", RENEW: "Продление", CHANGE: "Смена тарифа" };
const gigabytes = (bytes: number) => (bytes / 1024 ** 3).toLocaleString("ru-RU", { maximumFractionDigits: 1 });

function Devices({ subscriptionId }: { subscriptionId: number }) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const result = await callV1<{ items: Device[] }>(`/auth/v1/session/subscriptions/devices?subscription_id=${subscriptionId}`, null);
    if (result.status === 200 && result.data) setDevices(result.data.items);
    else setError("Не удалось загрузить устройства.");
  }, [subscriptionId]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void load(); }, [load]);

  async function remove(device: Device) {
    if (!window.confirm("Отключить это устройство? Чтобы вернуть его, подписку придётся добавить заново.")) return;
    setError("");
    const result = await callV1<{ code?: string }>("/auth/v1/session/subscriptions/devices/remove",
      { subscription_id: subscriptionId, hwid: device.hwid });
    if (result.status === 204) await load();
    else setError(reason(result.data?.code));
  }
  if (error) return <FormMessage text={error} />;
  if (!devices) return <p className="m-0 text-600" role="status">Загружаем устройства…</p>;
  if (devices.length === 0) return <p className="m-0 text-600">Подключённых устройств пока нет.</p>;
  return (
    <ul className="list-none p-0 m-0 flex flex-column gap-2">
      {devices.map(device => (
        <li key={device.hwid} className="flex justify-content-between align-items-center gap-3">
          <span>{device.name || device.device_model || device.platform || "Устройство"}
            <small className="block text-600">Заходило {dateText(device.last_fetched_at)}</small></span>
          <Button type="button" text severity="danger" onClick={() => remove(device)}>Отключить</Button>
        </li>
      ))}
    </ul>
  );
}

function SubscriptionCard({ item, onBuy }: { item: Subscription; onBuy(purchase: Purchase): void }) {
  const [link, setLink] = useState("");
  const [error, setError] = useState("");
  const [devices, setDevices] = useState(false);
  const usable = item.status === "ACTIVE" && !item.paused_by_channel_leave;

  async function connect() {
    setError("");
    const result = await callV1<{ url: string }>(`/auth/v1/session/subscriptions/connect?subscription_id=${item.id}`, null);
    if (result.status === 200 && result.data) setLink(result.data.url);
    else setError("Не удалось получить ссылку. Попробуйте ещё раз.");
  }
  async function reissue() {
    if (!window.confirm("Старая ссылка перестанет работать на всех устройствах. Выпустить новую?")) return;
    setError("");
    const result = await callV1<{ code?: string }>("/auth/v1/session/subscriptions/reissue", { subscription_id: item.id });
    if (result.status === 204) await connect();
    else setError(reason(result.data?.code));
  }
  return (
    <Card title={item.plan_name}>
      <div className="flex flex-column gap-1">
        <strong>{item.paused_by_channel_leave ? "Приостановлена: вернитесь в канал" : statuses[item.status] ?? item.status}{item.is_trial ? ", пробная" : ""}</strong>
        <span>{item.is_unlimited ? "Без срока" : `${item.status === "EXPIRED" ? "Закончилась" : "Действует до"} ${dateText(item.expire_at)}`}</span>
        {item.grace_until && item.status === "EXPIRED" ? <span>Доступ сохранён до {dateText(item.grace_until)}</span> : null}
        <span className="text-600">
          Трафик: {typeof item.used_traffic === "number" ? `${gigabytes(item.used_traffic)} из ` : ""}
          {item.effective_traffic_limit ? `${item.effective_traffic_limit} ГБ` : "без ограничений"}.
          {" "}Устройства: {item.effective_device_limit ? `до ${item.effective_device_limit}` : "без ограничений"}.
        </span>
      </div>
      <FormMessage text={error} />
      {link ? (
        <div className="flex flex-column gap-2">
          <a className="p-button justify-content-center no-underline" href={link} target="_blank" rel="noreferrer">Открыть страницу подключения</a>
          <label className="flex flex-column gap-2">Ссылка подписки. Не передавайте её другим.
            <InputText readOnly value={link} onFocus={event => event.currentTarget.select()} /></label>
          <Button type="button" text onClick={reissue}>Перевыпустить ссылку</Button>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {usable && !link ? <Button type="button" onClick={connect}>Подключить</Button> : null}
        {!item.is_unlimited && !item.is_trial ? <Button type="button" outlined={usable} onClick={() => onBuy({ type: "RENEW", subscriptionId: item.id })}>Продлить</Button> : null}
        {!item.is_trial && item.status === "ACTIVE" ? <Button type="button" outlined onClick={() => onBuy({ type: "CHANGE", subscriptionId: item.id, planId: item.plan_id })}>Сменить тариф</Button> : null}
        <Button type="button" text aria-expanded={devices} onClick={() => setDevices(value => !value)}>Устройства</Button>
      </div>
      {devices ? <Devices subscriptionId={item.id} /> : null}
    </Card>
  );
}

function Promocode({ subscriptions, onDone }: { subscriptions: Subscription[]; onDone(): void }) {
  const [code, setCode] = useState("");
  const [target, setTarget] = useState("");
  const [choose, setChoose] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: "error" | "success" } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setMessage(null);
    const result = await callV1<{ code?: string }>("/auth/v1/session/promocode",
      { code: code.trim(), subscription_id: choose && target ? Number(target) : null });
    setBusy(false);
    if (result.status === 204) {
      setCode(""); setChoose(false); setTarget("");
      setMessage({ text: "Код применён.", tone: "success" });
      onDone();
      return;
    }
    if (result.data?.code === "TARGET_SUBSCRIPTION_REQUIRED") setChoose(true);
    setMessage({ text: result.status === 400 ? "Проверьте код: в нём есть недопустимые символы." : reason(result.data?.code), tone: "error" });
  }
  return (
    <Card title="Промокод или подарок">
      <form className="flex flex-column gap-3" onSubmit={submit} aria-busy={busy}>
        <label className="flex flex-column gap-2">Код
          <InputText value={code} required maxLength={64} autoComplete="off" onChange={event => setCode(event.currentTarget.value)} /></label>
        {choose ? (
          <label className="flex flex-column gap-2">Подписка
            <select className="p-inputtext" required value={target} onChange={event => setTarget(event.currentTarget.value)}>
              <option value="">Выберите</option>
              {subscriptions.map(item => <option key={item.id} value={item.id}>{item.plan_name}, до {dateText(item.expire_at)}</option>)}
            </select></label>
        ) : null}
        <FormMessage text={message?.text ?? ""} tone={message?.tone} />
        <Button type="submit" outlined disabled={busy}>Применить</Button>
      </form>
    </Card>
  );
}

export function V1Cabinet({ inviteBase, planCode = null, renewId = null }: {
  inviteBase: string; planCode?: string | null; renewId?: number | null;
}) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [failed, setFailed] = useState(false);
  const [purchase, setPurchase] = useState<Purchase | null>(planCode ? { type: "NEW", planCode }
    : renewId ? { type: "RENEW", subscriptionId: renewId } : null);
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    const result = await callV1<Overview>("/auth/v1/session/overview");
    if (result.status === 401) return;
    setFailed(result.status !== 200);
    if (result.status === 200) setOverview(result.data);
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void load(); }, [load]);

  async function logout() {
    await releaseDevicePush(v1Push.remove);
    await fetch("/auth/v1/session", { method: "DELETE", credentials: "same-origin", cache: "no-store" }).catch(() => null);
    window.location.assign("/login");
  }
  async function activateTrial() {
    setNotice("");
    const result = await callV1<{ code?: string }>("/auth/v1/session/trial");
    if (result.status === 204) await load();
    else setNotice(reason(result.data?.code));
  }

  if (!overview) {
    return failed ? (
      <Card title="Кабинет временно недоступен">
        <p className="m-0">Не удалось получить данные. Подписка продолжает работать.</p>
        <Button type="button" onClick={load}>Повторить</Button>
      </Card>
    ) : <p role="status">Загружаем кабинет…</p>;
  }
  if (purchase) {
    return <V1Purchase purchase={purchase} email={overview.profile.email} onClose={() => {
      setPurchase(null); void load();
      if (planCode || renewId) window.history.replaceState(null, "", "/cabinet"); // a reload must not reopen it
    }} />;
  }
  const { subscriptions, orders, referral, trial } = overview;
  return (
    <div className="flex flex-column gap-4">
      <div className="flex justify-content-between align-items-center gap-3">
        <span className="text-600">{overview.profile.email ?? overview.profile.name ?? "Вход через Telegram"}</span>
        <Button type="button" text onClick={logout}>Выйти</Button>
      </div>
      {failed ? <FormMessage text="Не удалось обновить данные. Показаны прежние." /> : null}
      <FormMessage text={notice} />
      {subscriptions.map(item => <SubscriptionCard key={item.id} item={item} onBuy={setPurchase} />)}
      <Card title={subscriptions.length ? "Ещё одна подписка" : "Подписки пока нет"}>
        {trial ? (
          <Button type="button" onClick={activateTrial}>
            Попробовать бесплатно{typeof trial.duration_days === "number" ? `, ${period(trial.duration_days)}` : ""}
          </Button>
        ) : null}
        <Button type="button" outlined={subscriptions.length > 0 || Boolean(trial)} onClick={() => setPurchase({ type: "NEW" })}>Выбрать тариф</Button>
      </Card>
      <Promocode subscriptions={subscriptions} onDone={load} />
      {referral?.referral_code ? (
        <Card title="Приглашайте друзей">
          <label className="flex flex-column gap-2">Ваша ссылка
            <InputText readOnly value={`${inviteBase}/invite/${encodeURIComponent(referral.referral_code)}`} onFocus={event => event.currentTarget.select()} /></label>
          <span className="text-600">Баллы: {Number(referral.points)}. Бонусные дни: {referral.bonus_days}.</span>
        </Card>
      ) : null}
      <V1Account name={overview.profile.name ?? ""} onChanged={load} />
      <PushNotificationsCard available api={v1Push} />
      <Card title="Платежи">
        {orders === null ? <p className="m-0">Не удалось загрузить платежи.</p> : orders.length === 0 ? <p className="m-0 text-600">Платежей пока нет.</p> : (
          <ul className="list-none p-0 m-0 flex flex-column gap-3">
            {orders.map(order => (
              <li key={order.id} className="flex justify-content-between gap-3">
                <span>{orderTypes[order.purchase_type]}: {order.plan_name}, {period(order.duration_days)}
                  <small className="block text-600">№ {order.id}{order.created_at ? `, ${dateText(order.created_at)}` : ""}</small></span>
                <span className="text-right white-space-nowrap">{money(order.final_price, order.currency)}
                  <small className="block text-600">{orderStatuses[order.status]}</small></span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
