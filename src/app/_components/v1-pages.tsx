import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import type { ReactNode } from "react";

import { createChatwootWidgetConfig } from "@/app/_composition/support-runtime";
import { supportChatUserId } from "@/app/_composition/native-support-chat";
import { getEnv, loadNativeSession, nativeOrigin, readNativeSessionHandle } from "@/app/_composition/remnashop-v1-runtime";
import { loadNativeSignInMethods } from "@/app/auth/v1/email/load-native-email-availability";
import { AuthShell } from "@/frontend/components/auth-shell";
import { SupportChatFloatingButton } from "@/frontend/components/chatwoot-open-button";
import { SupportChatSessionBoundary } from "@/frontend/components/chatwoot-session-context";
import { SupportChatGuestBoundary } from "@/frontend/components/chatwoot-widget";
import { V1Cabinet } from "./v1/v1-cabinet";
import { V1Login } from "./v1/v1-login";
import { V1PaymentResult } from "./v1/v1-payment-result";
import { V1SupportChat } from "./v1/v1-support-chat";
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

export async function V1Shell({ title, children, session }: {
  title: string; children: ReactNode; session?: Session | null | "unknown";
}) {
  const branding = getBranding();
  const current = session === undefined ? await currentSession() : session;
  const owner = current === "unknown" ? null : current;
  const chatwoot = createChatwootWidgetConfig(owner && {
    userId: supportChatUserId(owner.userId), email: owner.canonicalEmail, emailVerified: owner.canonicalEmail !== null,
    telegramId: null, telegramUsername: null, fullName: null, displayName: null,
  });
  return (
    <SupportChatSessionBoundary authenticated={owner !== null} chatwootConfig={chatwoot}>
      <div className="surface-ground min-h-screen">
        <header className="surface-card py-3">
          <nav className="mx-auto px-3 flex align-items-center gap-4" style={{ maxWidth: "48rem" }} aria-label="Основная навигация">
            <Link className="font-bold text-900 no-underline mr-auto" href="/cabinet">{branding.name}</Link>
            <Link className="no-underline" href="/support">Поддержка</Link>
            <Link className="no-underline" href="/install">Установить</Link>
          </nav>
        </header>
        <main className="mx-auto px-3 py-4" style={{ maxWidth: "48rem" }}>
          <h1 className="text-3xl mt-0">{title}</h1>
          {children}
        </main>
      </div>
      {chatwoot ? <><V1SupportChat config={chatwoot} /><SupportChatFloatingButton /></> : <SupportChatGuestBoundary />}
    </SupportChatSessionBoundary>
  );
}

export async function V1CabinetPage({ searchParams }: {
  searchParams: Promise<{ plan?: string | string[]; renew?: string | string[] }>;
}) {
  const search = await searchParams;
  const plan = normalizePlanCode(search.plan);
  const renew = plan ? null : normalizeSubscriptionId(search.renew);
  const wanted = plan ? "?plan=" + plan : renew ? "?renew=" + renew : "";
  const session = await currentSession();
  if (!session) redirect("/login" + (wanted ? "?redirect_to=" + encodeURIComponent("/cabinet" + wanted) : ""));
  return (
    <V1Shell title="Личный кабинет" session={session}>
      <V1Cabinet inviteBase={new URL(getEnv().publicAppUrl).origin} planCode={plan} renewId={renew} />
    </V1Shell>
  );
}

export async function V1LoginPage({ redirectTo, ended }: { redirectTo: string; ended: boolean }) {
  if (!ended) {
    const session = await currentSession();
    if (session && session !== "unknown") redirect(redirectTo);
  }
  const { email, telegram, oauth } = await loadNativeSignInMethods();
  return (
    <AuthShell title="Вход" description="Пришлём код на e-mail или подтвердим вход в Telegram.">
      <V1Login redirectTo={redirectTo} email={email.kind === "available"} telegram={telegram} oauth={oauth}
        turnstileSiteKey={email.kind === "available" ? email.turnstileSiteKey : undefined} />
    </AuthShell>
  );
}

export async function V1PaymentResultPage({ orderId }: { orderId: number }) {
  const session = await currentSession();
  if (!session) redirect("/login?redirect_to=" + encodeURIComponent(`/payment/result?order_id=${orderId}`));
  return <V1Shell title="Оплата" session={session}><V1PaymentResult orderId={orderId} /></V1Shell>;
}
