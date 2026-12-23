"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { usePushNotificationsController } from "@/frontend/hooks/use-push-notifications-controller";
import { V1Account } from "./v1-account";
import { callV1, reason } from "./v1-api";
import { useSignOut } from "./v1-frame";
import { v1Push } from "./v1-push";
import { themeCookie } from "./v1-theme";
import { refreshOverview, useOverview } from "./v1-store";
import { discountOf } from "./v1-subscription";
import { Btn, buttonClass, Card, Dialog, FormMessage, Icon, Loading, Row, Tile, useConfirm } from "./v1-ui";

type LegalDocument = { kind: string; title: string; body: string };

const pushTexts: Record<string, string> = {
  loading: "Проверяем настройки устройства…", on: "Включены на этом устройстве", off: "Выключены на этом устройстве",
  denied: "Запрещены: разрешите их для этого сайта в настройках браузера", unsupported: "Не поддерживаются в этом браузере",
  "ios-install": "На iPhone и iPad работают в установленном приложении",
};
function PushRow() {
  const { status, pending, message, enable, disable } = usePushNotificationsController(true, v1Push);
  if (status === "hidden") return null;
  return (
    <Card className="cab-list"><ul>
      <Row icon={<Icon name="bell" />} title="Push-уведомления" hint={message?.text ?? pushTexts[status]}
        action={status === "off" ? <Btn tone="accent" className="is-small" busy={pending} onClick={() => void enable()}>Включить</Btn>
          : status === "on" ? <Btn className="is-small" busy={pending} onClick={() => void disable()}>Выключить</Btn>
            : status === "ios-install" ? <a className={buttonClass("glass", "is-small")} href="/install">Установить</a> : null} />
    </ul></Card>
  );
}

function OtherSessions() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: "error" | "success" } | null>(null);
  const [ask, question] = useConfirm();
  async function end() {
    if (!await ask({ title: "Выйти на всех других устройствах?", text: "На каждом из них придётся войти заново. Здесь вы останетесь в кабинете.", action: "Выйти везде", danger: true })) return;
    setBusy(true); setMessage(null);
    const result = await callV1<{ code?: string }>("/auth/v1/session/sign-out-others");
    setBusy(false);
    setMessage(result.status === 204 ? { text: "Все другие сеансы завершены.", tone: "success" } : { text: reason(result.data?.code), tone: "error" });
  }
  return (
    <Card className="cab-list"><ul><Row icon={<Icon name="desktop" />} title="Другие устройства" hint="Выйти везде, кроме этого устройства"
      action={<Btn tone="danger" className="is-small" busy={busy} onClick={end}>Выйти</Btn>} /></ul>
      <FormMessage text={message?.text ?? ""} tone={message?.tone} />{question}</Card>
  );
}

export function V1Profile({ light, version }: { light: boolean; version: string }) {
  const { overview, failed } = useOverview();
  const router = useRouter();
  const [documents, setDocuments] = useState<LegalDocument[]>([]);
  const [reading, setReading] = useState<LegalDocument | "list" | null>(null);
  const [signOut, question] = useSignOut();
  useEffect(() => {
    void callV1<{ items: LegalDocument[] }>("/auth/v1/session/documents").then(({ data }) => setDocuments(data?.items ?? []));
  }, []);
  if (!overview) {
    return failed ? <Card title="Профиль временно недоступен"><Btn icon="refresh" onClick={() => refreshOverview(true)}>Повторить</Btn></Card>
      : <Loading label="Загружаем профиль…" blocks={3} />;
  }
  const { profile, referral } = overview;
  const discount = discountOf(profile);
  const name = profile.name || profile.email || "Аккаунт";
  function changeTheme() {
    document.cookie = `${themeCookie}=${light ? "dark" : "light"}; path=/; max-age=31536000; samesite=lax; secure`;
    router.refresh();
  }
  return (
    <div className="cab-stack">
      <section className="cab-card cab-me" aria-label="Аккаунт">
        <span className="cab-avatar">{name.slice(0, 1).toUpperCase()}</span>
        <span className="cab-row__text"><strong>{name}</strong><small>ID {profile.id}</small></span>
        <Btn tone="danger" className="is-small" icon="sign-out" onClick={() => void signOut()}>Выйти</Btn>
      </section>
      <div className="cab-tiles">
        {referral ? <><Tile value={Number(referral.points).toLocaleString("ru-RU")} label="Баллов" /><Tile value={referral.bonus_days} label="Бонусных дней" /></> : null}
        <Tile value={`${discount}%`} label="Ваша скидка" />
        <Tile icon="receipt" label="Платежи" onClick={() => router.push("/profile/payments")} />
        {documents.length ? <Tile icon="file" label="Документы" onClick={() => setReading(documents.length === 1 ? documents[0] : "list")} /> : null}
        <Tile icon={light ? "moon" : "sun"} label={light ? "Тёмное оформление" : "Светлое оформление"} onClick={changeTheme} />
      </div>
      <PushRow />
      <V1Account key={profile.name ?? ""} name={profile.name ?? ""} onChanged={() => void refreshOverview(true)} />
      <OtherSessions />
      <p className="cab-version" aria-label={`Версия приложения ${version}`}>Версия {version}</p>
      {reading === "list" ? <Dialog title="Документы" icon="file" onClose={() => setReading(null)}><ul className="cab-list">
        {documents.map(item => <Row key={item.kind} icon={<Icon name="file" />} title={item.title} onClick={() => setReading(item)} />)}</ul></Dialog>
        : reading ? <Dialog title={reading.title} icon="file" onClose={() => setReading(null)}><p className="cab-pre">{reading.body}</p></Dialog> : null}
      {question}
    </div>
  );
}
