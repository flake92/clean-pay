import type { Metadata } from "next";

import { AuthShell } from "@/frontend/components/auth-shell";
import { UnsubscribePanel } from "@/frontend/components/unsubscribe-panel";

import { NativeMarketingUnsubscribePanel } from "@/frontend/components/native-marketing-unsubscribe-panel";
import { isNativeMarketingCapability, nativeMarketingUnsubscribeEnabled } from "@/shared/edge/native-marketing-unsubscribe";

export const metadata: Metadata = {
  title: "Отписка от писем",
  robots: { index: false, follow: false },
};

export default async function UnsubscribePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[]; native?: string | string[] }>;
}) {
  const params = await searchParams;
  const { token } = params;

  if (Object.keys(params).length === 1 && params.native === "marketing" &&
      nativeMarketingUnsubscribeEnabled(process.env)) {
    return (
      <main className="surface-ground auth-page flex align-items-center justify-content-center">
        <section className="surface-card auth-card auth-card-content text-center">
          <h1 className="text-900 text-3xl font-medium">Отписка от маркетинговых рассылок</h1>
          <p>Подтвердите, что больше не хотите получать маркетинговые рассылки.</p>
          <NativeMarketingUnsubscribePanel />
        </section>
      </main>
    );
  }

  return (
    <AuthShell
      title="Отписка от писем"
      description="Подтвердите, что больше не хотите получать эти письма."
    >
      <UnsubscribePanel token={typeof token === "string" && !isNativeMarketingCapability(token) ? token : ""} />
    </AuthShell>
  );
}
