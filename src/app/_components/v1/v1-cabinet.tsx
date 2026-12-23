"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";

import { InstallAppButton } from "@/frontend/components/install-app-button";
import { callV1, dateText, period, reason } from "./v1-api";
import { V1AutoRenew } from "./v1-auto-renew";
import { V1Devices } from "./v1-devices";
import { refreshOverview, useOverview, type Overview, type Subscription } from "./v1-store";
import { gigabytes, isUsable, subscriptionNotice, timeLeft, traffic, type Notice } from "./v1-subscription";
import { Btn, buttonClass, Card, Dialog, FormMessage, Icon, Loading, Tile } from "./v1-ui";

function SubscriptionCard({ item, devices, chosen, onChoose }: { item: Subscription; devices: number | null; chosen: boolean; onChoose(): void }) {
  const { used, limit, left, percent } = traffic(item);
  const tone = percent === null || percent > 25 ? "good" : percent > 10 ? "warning" : "bad";
  const limitText = item.effective_device_limit;
  return (
    <button type="button" className="cab-sub" aria-pressed={chosen} onClick={onChoose}>
      <span className="cab-sub__name"><span><Icon name="bolt" />{item.plan_name}{item.is_trial ? <em>пробная</em> : null}</span><small>#{String(item.id).padStart(4, "0")}</small></span>
      <span className="cab-sub__traffic">
        <span><strong>{limit === null ? "∞" : left === null ? gigabytes(limit) : gigabytes(left)}</strong>
          {used === null ? null : <small>израсходовано {gigabytes(used)}</small>}</span>
        <span className="cab-meter" data-tone={tone}><span style={{ width: `${limit === null ? 100 : percent ?? 100}%` }} /></span>
        <small>{limit === null ? "безлимитный трафик" : left === null ? "лимит трафика" : `осталось из ${gigabytes(limit)}`}</small>
      </span>
      <span className="cab-sub__facts">
        <span title={item.is_unlimited ? undefined : `до ${dateText(item.expire_at)}`}><small>Осталось</small><b>{timeLeft(item)}</b></span>
        <span><small>Устройства</small><b>{devices === null ? limitText ? `до ${limitText}` : "∞" : `${devices} из ${limitText || "∞"}`}</b></span>
      </span>
    </button>
  );
}

function NoticeBar({ notice, item, channel }: { notice: Notice; item: Subscription; channel: string | null }) {
  const text = <><i className="cab-notice__dot" /><span><strong>{notice.title}</strong><small>{notice.hint}</small></span></>;
  if (notice.action === "channel") {
    return channel ? <a className="cab-notice" data-tone={notice.tone} href={channel} target="_blank" rel="noreferrer">{text}<Icon name="chevron-right" /></a>
      : <div className="cab-notice" data-tone={notice.tone}>{text}</div>;
  }
  const to = notice.action === "support" ? "/support" : notice.action === "buy" ? "/tariffs" : `/tariffs?renew=${item.id}`;
  return <Link className="cab-notice" data-tone={notice.tone} href={to} prefetch={false}>{text}<Icon name="chevron-right" /></Link>;
}

function Promocode({ subscriptions, onClose }: { subscriptions: Subscription[]; onClose(): void }) {
  const [code, setCode] = useState("");
  const [target, setTarget] = useState("");
  const [choose, setChoose] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    const result = await callV1<{ code?: string }>("/auth/v1/session/promocode",
      { code: code.trim(), subscription_id: choose && target ? Number(target) : null });
    setBusy(false);
    if (result.status === 204) { setDone(true); void refreshOverview(true); return; }
    if (result.data?.code === "TARGET_SUBSCRIPTION_REQUIRED") setChoose(true);
    setError(result.status === 400 ? "Проверьте код: в нём есть недопустимые символы." : reason(result.data?.code));
  }
  if (done) return <Dialog title="Код применён" icon="check" onClose={onClose} actions={<Btn tone="accent" onClick={onClose}>Готово</Btn>}><p>Подписки и скидка в кабинете уже обновлены.</p></Dialog>;
  return (
    <Dialog title="Промокод или подарок" icon="percentage" onClose={onClose}>
      <form className="cab-stack" onSubmit={submit} aria-busy={busy}>
        <label className="cab-field">Код<input value={code} required autoFocus maxLength={64} autoComplete="off" placeholder="Введите код" onChange={event => setCode(event.currentTarget.value)} /></label>
        {choose ? (
          <label className="cab-field">К какой подписке применить?
            <select required value={target} onChange={event => setTarget(event.currentTarget.value)}>
              <option value="">Выберите</option>
              {subscriptions.map(item => <option key={item.id} value={item.id}>{item.plan_name}, до {dateText(item.expire_at)}</option>)}
            </select></label>
        ) : null}
        <FormMessage text={error} />
        <Btn type="submit" tone="accent" busy={busy}>Применить</Btn>
      </form>
    </Dialog>
  );
}

function Trial({ trial }: { trial: NonNullable<Overview["trial"]> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function activate() {
    setBusy(true); setError("");
    const result = await callV1<{ code?: string }>("/auth/v1/session/trial");
    if (result.status === 204) await refreshOverview(true);
    else setError(reason(result.data?.code));
    setBusy(false);
  }
  return (
    <>
      <Btn tone="primary" icon="gift" busy={busy} onClick={activate}>
        Попробовать бесплатно{typeof trial.duration_days === "number" ? `, ${period(trial.duration_days)}` : ""}</Btn>
      <FormMessage text={error} />
    </>
  );
}

const installKey = "clean-pay:install-card-dismissed";
/** Shown only where the browser can put the cabinet on the home screen: the button itself decides that. */
function InstallCard() {
  const [closed, setClosed] = useState(() => {
    try { return typeof window !== "undefined" && window.localStorage.getItem(installKey) !== null; } catch { return true; }
  });
  if (closed) return null;
  return (
    <Card className="cab-install" title="Кабинет на главном экране">
      <p>Открывается в одно касание, как приложение.</p>
      <div className="cab-actions">
        <Btn onClick={() => { setClosed(true); try { window.localStorage.setItem(installKey, "1"); } catch { /* it returns next time */ } }}>Не сейчас</Btn>
        <InstallAppButton />
      </div>
    </Card>
  );
}

export function V1Cabinet() {
  const { overview, failed } = useOverview();
  const [picked, setPicked] = useState<number | null>(null);
  const [devices, setDevices] = useState<Record<number, number>>({});
  const [promocode, setPromocode] = useState(false);
  const rail = useRef<HTMLDivElement>(null);

  if (!overview) {
    return failed ? (
      <Card title="Кабинет временно недоступен">
        <p>Не удалось получить данные. Подписка продолжает работать.</p>
        <Btn tone="accent" icon="refresh" onClick={() => refreshOverview(true)}>Повторить</Btn>
      </Card>
    ) : <Loading label="Загружаем кабинет…" blocks={3} />;
  }
  const { subscriptions, trial, shop } = overview;
  const chosen = subscriptions.find(item => item.id === picked) ?? subscriptions.find(isUsable) ?? subscriptions[0] ?? null;
  const notice = chosen ? subscriptionNotice(chosen) : null;
  const active = subscriptions.filter(item => item.status === "ACTIVE" || item.status === "LIMITED").length;
  const room = !shop?.max_active_subscriptions || active < shop.max_active_subscriptions;

  function choose(item: Subscription, card: Element | undefined) {
    setPicked(item.id);
    card?.scrollIntoView?.({ behavior: "smooth", block: "nearest", inline: "center" });
  }
  return (
    <div className="cab-stack">
      {failed ? <FormMessage text="Не удалось обновить данные. Показаны прежние." /> : null}
      {chosen ? (
        <>
          <div className="cab-rail" ref={rail} role="group" aria-label="Подписки">
            {subscriptions.map((item, index) => <SubscriptionCard key={item.id} item={item} devices={devices[item.id] ?? null}
              chosen={item.id === chosen.id} onChoose={() => choose(item, rail.current?.children[index])} />)}
            {room ? <Link className="cab-sub is-new" href="/tariffs" prefetch={false}><Icon name="plus" />Купить ещё одну подписку</Link> : null}
          </div>
          {notice ? <NoticeBar notice={notice} item={chosen} channel={shop?.channel_url ?? null} /> : null}
          <div className="cab-tiles is-actions">
            {isUsable(chosen) ? <Link className="cab-tile is-main" href={`/connect?subscription=${chosen.id}`} prefetch={false}><span className="cab-dot"><Icon name="link" /></span><span>Подключить к устройству</span></Link> : null}
            {chosen.is_trial ? <Link className="cab-tile" href="/tariffs" prefetch={false}><span className="cab-dot is-accent"><Icon name="shopping-cart" /></span><span>Оформить</span></Link> : null}
            {!chosen.is_unlimited && !chosen.is_trial && (chosen.status !== "DISABLED" || chosen.held) ? <Link className="cab-tile" href={`/tariffs?renew=${chosen.id}`} prefetch={false}><span className="cab-dot is-accent"><Icon name="sync" /></span><span>Продлить</span></Link> : null}
            {!chosen.is_trial && isUsable(chosen) ? <Link className="cab-tile" href={`/tariffs?change=${chosen.id}`} prefetch={false}><span className="cab-dot is-accent"><Icon name="sliders-h" /></span><span>Сменить тариф</span></Link> : null}
            <Tile icon="percentage" label="Промокод" onClick={() => setPromocode(true)} />
          </div>
          <InstallCard />
          {chosen.is_trial ? null : <V1AutoRenew key={`renew-${chosen.id}`} subscriptionId={chosen.id} />}
          <V1Devices key={`devices-${chosen.id}`} subscriptionId={chosen.id} limit={chosen.effective_device_limit}
            canRemove={shop?.device_single_reset_enabled ?? true} canClear={shop?.device_all_reset_enabled ?? true} keepsLink={shop?.device_all_reset_changes_link === false}
            onCount={count => setDevices(value => value[chosen.id] === count ? value : { ...value, [chosen.id]: count })} />
        </>
      ) : (
        <Card className="cab-empty">
          <span className="cab-dot is-accent is-big"><Icon name="shield" /></span>
          <h2>Подписки пока нет</h2>
          <p>Выберите тариф, оплатите и подключите свои устройства за пару минут.</p>
          {trial ? <Trial trial={trial} /> : null}
          <Link className={buttonClass(trial ? "glass" : "primary")} href="/tariffs" prefetch={false}><Icon name="shopping-cart" />Выбрать тариф</Link>
          <Btn tone="plain" icon="percentage" onClick={() => setPromocode(true)}>Ввести промокод</Btn>
        </Card>
      )}
      {chosen && trial ? <Card title="Пробная подписка"><Trial trial={trial} /></Card> : null}
      {promocode ? <Promocode subscriptions={subscriptions} onClose={() => setPromocode(false)} /> : null}
    </div>
  );
}
