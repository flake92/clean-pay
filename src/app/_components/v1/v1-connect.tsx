"use client";

import { useCallback, useEffect, useState } from "react";

import type { ConnectGuide } from "@/app/_composition/native-cabinet-pages";
import { callV1, reason } from "./v1-api";
import { useOverview } from "./v1-store";
import { isUsable } from "./v1-subscription";
import { Btn, buttonClass, Card, CopyField, copyText, FormMessage, Icon, Loading, Qr, useConfirm } from "./v1-ui";

type App = ConnectGuide["platforms"][number]["apps"][number];
type GuideButton = App["steps"][number]["buttons"][number];
const platforms: Record<string, { name: string; hint: string; icon: string }> = {
  ios: { name: "iPhone и iPad", hint: "iOS", icon: "apple" }, android: { name: "Android", hint: "Телефон и планшет", icon: "android" },
  windows: { name: "Windows", hint: "ПК и ноутбук", icon: "microsoft" }, macos: { name: "Mac", hint: "MacBook и iMac", icon: "apple" },
  linux: { name: "Linux", hint: "Компьютер", icon: "desktop" }, androidtv: { name: "Android TV", hint: "Телевизор и приставка", icon: "desktop" },
  appletv: { name: "Apple TV", hint: "Приставка Apple", icon: "apple" },
};
const icons: Record<string, string> = { download: "download", plus: "plus", power: "power-off", settings: "cog", check: "check", link: "link",
  qr: "qrcode", info: "info-circle", shield: "shield", globe: "globe" };
const say = (text: Record<string, string> | null) => text ? text.ru ?? text.en ?? Object.values(text)[0] ?? "" : "";

/** Which of the guide's platforms this browser runs on. An iPad presents itself as a Mac with a touch screen. */
export function detectPlatform(agent: string, touches = 0) {
  if (/iphone|ipad|ipod/iu.test(agent) || (/macintosh/iu.test(agent) && touches > 1)) return "ios";
  if (/android/iu.test(agent)) return /\btv\b|aft[a-z]|bravia/iu.test(agent) ? "androidtv" : "android";
  if (/windows/iu.test(agent)) return "windows";
  if (/macintosh/iu.test(agent)) return "macos";
  return /linux|x11/iu.test(agent) ? "linux" : null;
}
/** Happ gets its encrypted link: a plain one opens the app but may not add the subscription. */
export const appLink = (template: string, encode: "raw" | "component", url: string, happ?: string | null) =>
  happ && template === "happ://add/{{SUBSCRIPTION_LINK}}" ? happ : template.replaceAll("{{SUBSCRIPTION_LINK}}", () => encode === "component" ? encodeURIComponent(url) : url);

function StepButton({ button, url, happ, first }: { button: GuideButton; url: string; happ: string | null; first: boolean }) {
  const [copied, setCopied] = useState(false);
  const tone = first ? "primary" : "glass";
  if (button.kind === "copy_link") {
    return <Btn tone={tone} icon={copied ? "check" : "copy"} onClick={async () => setCopied(await copyText(url))}>{copied ? "Скопировано" : say(button.label)}</Btn>;
  }
  return button.kind === "external"
    ? <a className={buttonClass(tone)} href={button.url} target="_blank" rel="noreferrer"><Icon name="download" />{say(button.label)}</a>
    : <a className={buttonClass(tone)} href={appLink(button.template, button.encode, url, happ)}><Icon name="plus" />{say(button.label)}</a>;
}

function LinkCard({ url, subscriptionId, canReissue, onReissued }: { url: string; subscriptionId: number; canReissue: boolean; onReissued(): Promise<void> }) {
  const [qr, setQr] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: "error" | "success" } | null>(null);
  const [ask, question] = useConfirm();
  async function reissue() {
    if (!await ask({ title: "Перевыпустить ссылку?", action: "Перевыпустить", danger: true,
      text: "Старая ссылка перестанет работать на всех устройствах: приложения нужно будет настроить заново." })) return;
    setBusy(true); setMessage(null);
    const result = await callV1<{ code?: string }>("/auth/v1/session/subscriptions/reissue", { subscription_id: subscriptionId });
    if (result.status === 204) { await onReissued(); setMessage({ text: "Новая ссылка готова. Добавьте её на свои устройства.", tone: "success" }); }
    else setMessage({ text: reason(result.data?.code), tone: "error" });
    setBusy(false);
  }
  return (
    <Card title="Ваша ссылка на подписку">
      <CopyField label="Ссылка подписки" value={url} hint="Не передавайте её другим" />
      {qr ? <Qr text={url} label="QR-код вашей подписки" /> : null}
      <div className="cab-actions is-stacked">
        <Btn icon="qrcode" aria-expanded={qr} onClick={() => setQr(value => !value)}>{qr ? "Скрыть QR-код" : "Показать QR-код"}</Btn>
        <a className={buttonClass()} href={url} target="_blank" rel="noreferrer"><Icon name="external-link" />Открыть страницу подписки</a>
        {canReissue ? <Btn icon="refresh" busy={busy} onClick={reissue}>Перевыпустить ссылку</Btn> : null}
      </div>
      <FormMessage text={message?.text ?? ""} tone={message?.tone} />
      {question}
    </Card>
  );
}

export function V1Connect({ subscriptionId }: { subscriptionId: number | null }) {
  const { overview, failed } = useOverview();
  const [guide, setGuide] = useState<ConnectGuide | null>(null);
  const [url, setUrl] = useState("");
  const [happ, setHapp] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [stage, setStage] = useState<"start" | "pick" | number>("start");
  const [other, setOther] = useState(false);
  const [platformId, setPlatformId] = useState<string | null>(null);
  const [appId, setAppId] = useState<string | null>(null);
  const item = overview?.subscriptions.find(row => subscriptionId ? row.id === subscriptionId : isUsable(row)) ?? null;
  const id = item && isUsable(item) ? item.id : null;

  const loadLink = useCallback(async () => {
    if (!id) return;
    const result = await callV1<{ url: string; happ?: string | null }>(`/auth/v1/session/subscriptions/connect?subscription_id=${id}`, null);
    if (result.status === 200 && result.data) { setUrl(result.data.url); setHapp(result.data.happ ?? null); setError(""); }
    else setError("Не удалось получить ссылку. Попробуйте ещё раз.");
  }, [id]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void loadLink(); }, [loadLink]);
  useEffect(() => {
    void callV1<ConnectGuide>("/auth/v1/session/connect-guide").then(({ data }) => setGuide(data?.platforms ? data : { platforms: [] }));
  }, []);

  if (overview && !id) {
    return <Card title="Подключить пока нельзя"><p>{item ? "Эта подписка сейчас не работает. Продлите её на главной странице." : "Действующей подписки нет."}</p>
      <a className={buttonClass("accent")} href="/cabinet">На главную</a></Card>;
  }
  if (error) return <Card title="Ссылка не получена"><FormMessage text={error} /><Btn tone="accent" icon="refresh" onClick={() => void loadLink()}>Повторить</Btn></Card>;
  if (failed && !overview) return <Card title="Кабинет временно недоступен"><p>Не удалось получить данные. Попробуйте чуть позже.</p></Card>;
  if (!url || !guide || !id) return <Loading label="Готовим подключение…" blocks={2} />;

  const link = <LinkCard url={url} subscriptionId={id} canReissue={overview?.shop?.link_reset_enabled ?? true} onReissued={loadLink} />;
  if (guide.platforms.length === 0) return <div className="cab-stack">{link}</div>;

  const mine = detectPlatform(window.navigator.userAgent, window.navigator.maxTouchPoints);
  const here = guide.platforms.find(row => row.id === mine && row.apps.length > 0);
  const platform = guide.platforms.find(row => row.id === platformId);
  const app = platform?.apps.find(row => row.id === appId) ?? platform?.apps.find(row => row.featured) ?? platform?.apps[0];
  const begin = (next: string, elsewhere: boolean) => { setPlatformId(next); setOther(elsewhere); setAppId(null); setStage(0); };

  if (typeof stage === "number" && platform && app) {
    const step = app.steps[Math.min(stage, app.steps.length - 1)];
    const last = stage >= app.steps.length - 1;
    return (
      <div className="cab-stack">
        <ol className="cab-steps" aria-label="Шаги">{app.steps.map((_, index) => (
          <li key={index} aria-current={index === stage ? "step" : undefined}><button type="button" onClick={() => setStage(index)}><span>Шаг {index + 1}</span></button></li>))}</ol>
        {platform.apps.length > 1 ? (
          <div className="cab-chips" role="group" aria-label="Приложение">{platform.apps.map(row => (
            <button key={row.id} type="button" aria-pressed={row.id === app.id} onClick={() => { setAppId(row.id); setStage(0); }}>{row.name}{row.featured ? <Icon name="star-fill" /> : null}</button>))}</div>
        ) : null}
        <section className="cab-card cab-hero" aria-live="polite">
          <span className="cab-rings"><Icon name={icons[step.icon] ?? "info-circle"} /></span>
          <h2>{say(step.title)}</h2>
          {step.body ? <p className="cab-pre">{say(step.body)}</p> : null}
          {other && step.buttons.some(button => button.kind === "deep_link") ? <><Qr text={url} label="QR-код вашей подписки" /><p>Отсканируйте код в приложении {app.name} на нужном устройстве.</p></> : null}
          {other && step.buttons.some(button => button.kind === "external") ? step.buttons.map((button, index) => button.kind === "external"
            ? <div key={index} className="cab-stack"><Qr text={button.url} label={`QR-код: ${say(button.label)} ${app.name}`} /><CopyField label="Ссылка на приложение" value={button.url} hint="Откройте на нужном устройстве" /></div> : null) : null}
          <div className="cab-hero__buttons">
            {(other ? step.buttons.filter(button => button.kind === "copy_link") : step.buttons).map((button, index) => <StepButton key={index} button={button} url={url} happ={happ} first={index === 0 && !other} />)}
            {last ? <a className={buttonClass(step.buttons.length ? "glass" : "primary")} href="/cabinet"><Icon name="check" />Готово</a>
              : <Btn tone={other ? "primary" : "accent"} onClick={() => setStage(stage + 1)}>Следующий шаг</Btn>}
            <Btn tone="plain" onClick={() => setStage(stage === 0 ? "start" : stage - 1)}>Назад</Btn>
          </div>
        </section>
        {link}
      </div>
    );
  }
  return (
    <div className="cab-stack">
      {stage === "start" && here ? (
        <section className="cab-hero">
          <h2>Настройка на {platforms[here.id]?.name ?? here.id}</h2>
          <p>Подключение займёт пару минут: приложение, подписка и включение.</p>
          <span className="cab-rings is-big"><Icon name="link" /></span>
          <div className="cab-hero__buttons">
            <Btn tone="primary" icon={platforms[here.id]?.icon} onClick={() => begin(here.id, false)}>Настроить на этом устройстве</Btn>
            <Btn icon="tablet" onClick={() => setStage("pick")}>Настроить на другом устройстве</Btn>
          </div>
        </section>
      ) : (
        <Card title="Какое устройство подключаем?" className="cab-list">
          <ul>{guide.platforms.filter(row => row.apps.length > 0).map(row => {
            const known = platforms[row.id] ?? { name: row.id, hint: "", icon: "desktop" };
            return <li key={row.id} className="cab-row"><button type="button" className="cab-row__main" onClick={() => begin(row.id, row.id !== mine)}>
              <span className="cab-dot"><Icon name={known.icon} /></span><span className="cab-row__text"><span>{known.name}</span><small>{known.hint}</small></span><Icon name="chevron-right" /></button></li>;
          })}</ul>
          {here ? <Btn tone="plain" onClick={() => setStage("start")}>Назад</Btn> : null}
        </Card>
      )}
      {link}
    </div>
  );
}
