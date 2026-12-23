import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import type { ReactNode } from "react";

import { createChatwootWidgetConfig } from "@/app/_composition/support-runtime";
import { supportChatUserId } from "@/app/_composition/native-support-chat";
import { getEnv, loadNativeSession, nativeOrigin, readNativeSessionHandle } from "@/app/_composition/remnashop-v1-runtime";
import { loadNativeSignInMethods } from "@/app/auth/v1/email/load-native-email-availability";
import "@/frontend/styles/cabinet.css";
import { SupportChatFloatingButton } from "@/frontend/components/chatwoot-open-button";
import { SupportChatSessionBoundary } from "@/frontend/components/chatwoot-session-context";
import { SupportChatGuestBoundary } from "@/frontend/components/chatwoot-widget";
import { APP_VERSION } from "@/shared/app-version";
import { V1Cabinet } from "./v1/v1-cabinet";
import { V1Connect } from "./v1/v1-connect";
import { V1Frame } from "./v1/v1-frame";
import { V1Login } from "./v1/v1-login";
import { V1Notifications } from "./v1/v1-notifications";
import { V1PaymentResult } from "./v1/v1-payment-result";
import { SavedMethods, V1Payments } from "./v1/v1-payments";
import { V1Profile } from "./v1/v1-profile";
import { V1Referral } from "./v1/v1-referral";
import { V1SupportChat } from "./v1/v1-support-chat";
import { V1Tariffs } from "./v1/v1-tariffs";
import { themeCookie } from "./v1/v1-theme";
import { normalizePlanCode, normalizeSubscriptionId } from "@/shared/edge/remnashop-v1-route-policy";
import { getBranding } from "@/shared/branding";

type Session = { userId: number; canonicalEmail: string | null };

/** "unknown" when Redis or RemnaShop did not answer: that is not a sign-out. */
async function currentSession(): Promise<Session | null | "unknown"> {
  await connection();
  const incoming = await headers();
  try {
    const handle = readNativeSessionHandle(new Request(getEnv().publicAppUrl, {
      headers: { cookie: incoming.get("cookie") ?? "" },
    }));
    return handle ? await loadNativeSession(nativeOrigin(), handle) : null;
  } catch {
    return "unknown";
  }
}

const lightTheme = async () => (await cookies()).get(themeCookie)?.value === "light";

/** The frame of a page. guest: no menu even for a signed-in customer. */
export async function V1Shell({ title, hint, icon, back, guest = false, children, session }: {
  title: string; hint?: string; icon?: string; back?: string; guest?: boolean; children: ReactNode; session?: Session | null | "unknown";
}) {
  const current = session === undefined ? await currentSession() : session;
  const owner = current === "unknown" ? null : current;
  const chatwoot = createChatwootWidgetConfig(owner && {
    userId: supportChatUserId(owner.userId), email: owner.canonicalEmail, emailVerified: owner.canonicalEmail !== null,
    telegramId: null, telegramUsername: null, fullName: null, displayName: null,
  });
  return (
    <SupportChatSessionBoundary authenticated={owner !== null} chatwootConfig={chatwoot}>
      <div className="cab" data-theme={await lightTheme() ? "light" : "dark"}>
        <V1Frame brand={getBranding()} title={title} hint={hint} icon={icon} back={back} guest={guest || current === null} version={APP_VERSION}>{children}</V1Frame>
      </div>
      {chatwoot && !guest ? <><V1SupportChat config={chatwoot} /><SupportChatFloatingButton /></> : <SupportChatGuestBoundary />}
    </SupportChatSessionBoundary>
  );
}

type Search = Promise<Record<string, string | string[] | undefined>>;

/** Sends a guest to sign in and brings the customer back to the same page. */
async function customerSession(path: string) {
  const session = await currentSession();
  if (!session) redirect("/login?redirect_to=" + encodeURIComponent(path));
  return session;
}

export async function V1CabinetPage({ searchParams }: { searchParams: Search }) {
  const search = await searchParams;
  // Links of 0.7: a shared plan and a renewal used to open here.
  const plan = normalizePlanCode(search.plan), renew = normalizeSubscriptionId(search.renew);
  if (plan || renew) redirect(plan ? "/tariffs?plan=" + plan : "/tariffs?renew=" + renew);
  const session = await customerSession("/cabinet");
  return <V1Shell title="Главная" session={session}><V1Cabinet /></V1Shell>;
}

export async function V1TariffsPage({ searchParams }: { searchParams: Search }) {
  const search = await searchParams;
  const plan = normalizePlanCode(search.plan);
  const renew = plan ? null : normalizeSubscriptionId(search.renew);
  const change = plan || renew ? null : normalizeSubscriptionId(search.change);
  const wanted = plan ? "?plan=" + plan : renew ? "?renew=" + renew : change ? "?change=" + change : "";
  const session = await customerSession("/tariffs" + wanted);
  return (
    <V1Shell title={renew ? "Продление" : change ? "Смена тарифа" : "Тарифы"} icon="shopping-cart" back={wanted ? "/cabinet" : undefined} session={session}>
      <V1Tariffs key={wanted} planCode={plan} renewId={renew} changeId={change} />
    </V1Shell>
  );
}

export async function V1ConnectPage({ searchParams }: { searchParams: Search }) {
  const id = normalizeSubscriptionId((await searchParams).subscription);
  const session = await customerSession("/connect" + (id ? "?subscription=" + id : ""));
  return <V1Shell title="Подключение" back="/cabinet" session={session}><V1Connect subscriptionId={id} /></V1Shell>;
}

export async function V1ReferralPage() {
  const session = await customerSession("/referral");
  return <V1Shell title="Пригласить друзей" icon="user-plus" session={session}><V1Referral inviteBase={new URL(getEnv().publicAppUrl).origin} /></V1Shell>;
}

export async function V1ProfilePage() {
  const session = await customerSession("/profile");
  return <V1Shell title="Профиль" icon="user" session={session}><V1Profile light={await lightTheme()} version={APP_VERSION} /></V1Shell>;
}

export async function V1PaymentsPage() {
  const session = await customerSession("/profile/payments");
  return <V1Shell title="История платежей" back="/profile" session={session}><div className="cab-stack"><SavedMethods /><V1Payments /></div></V1Shell>;
}

export async function V1NotificationsPage() {
  const session = await customerSession("/notifications");
  return <V1Shell title="Уведомления" back="/cabinet" session={session}><V1Notifications /></V1Shell>;
}

export async function V1LoginPage({ redirectTo, ended, spentInvite = false }: { redirectTo: string; ended: boolean; spentInvite?: boolean }) {
  if (!ended) {
    const session = await currentSession();
    if (session && session !== "unknown") redirect(redirectTo);
  }
  const { email, telegram, oauth } = await loadNativeSignInMethods();
  return (
    <V1Shell guest session={null} title="Войти или зарегистрироваться" hint="Подключайте свои устройства, следите за подпиской и трафиком, приглашайте друзей.">
      {spentInvite ? <p className="cab-note">Эта ссылка-приглашение уже использована или устарела. Попросите у друга новую или войдите без приглашения.</p> : null}
      <V1Login redirectTo={redirectTo} email={email.kind === "available"} telegram={telegram} oauth={oauth}
        turnstileSiteKey={email.kind === "available" ? email.turnstileSiteKey : undefined} />
    </V1Shell>
  );
}

export async function V1PaymentResultPage({ orderId }: { orderId: number }) {
  const session = await customerSession(`/payment/result?order_id=${orderId}`);
  return <V1Shell title="Оплата" icon="credit-card" back="/cabinet" session={session}><V1PaymentResult orderId={orderId} /></V1Shell>;
}
