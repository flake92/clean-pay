import { cache, Suspense, type ReactNode } from "react";

import { CabinetHeaderActions } from "@/frontend/components/cabinet-header-actions";
import { CabinetPanel } from "@/frontend/components/cabinet-panel";
import { CabinetSkeleton } from "@/frontend/components/cabinet-skeleton";
import { AppShell } from "@/app/_components/app-shell";
import { requireCabinetEntrySession } from "@/app/_composition/require-request-session";
import { PageHeader } from "@/frontend/components/page-header";
import {
  loadRequestCabinetViewModel,
  loadRequestReferralProgram,
} from "@/app/_composition/request-scoped-readers";
import { ReferralProgramPanel } from "@/frontend/components/referral-program-panel";
import {
  providerSessionRecoveryPath,
  sessionRefreshPath,
} from "@/shared/auth/session-navigation";
import { notFound, redirect } from "next/navigation";
import { headers } from "next/headers";
import {
  getEnv, loadNativeSession, nativeOrigin, nativeCabinetReadSessionEnabled, readNativeSessionHandle,
} from "@/app/_composition/remnashop-v1-runtime";
import { NativeConnectPreview } from "./native-connect-preview";
import { NativeCheckoutFixturePanel } from "./native-checkout-fixture-panel";
import { releaseCabinetCheckoutProps } from "@/app/_composition/release-cabinet-checkout";
import { nativeReferralPreviewEnabled } from "./native-referral-preview-view";
import { nativeNamePreviewEnabled } from "@/shared/edge/native-name-preview";
import { nativeBasePricePreviewEnabled, nativeChangePricePreviewEnabled, nativeRenewalPricePreviewEnabled } from "./native-base-price-view";
import { isolatedReleaseCabinetEnabled, nativeCabinetPreviewEnabled } from "@/shared/edge/native-cabinet-preview";
import { connection } from "next/server";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";
import { V1CabinetPage } from "@/app/_components/v1-pages";

const requireRequestCabinetEntrySession = cache(() => requireCabinetEntrySession("/cabinet"));

async function CabinetAccessBoundary({ children }: { children: ReactNode }) {
  await connection();
  await requireRequestCabinetEntrySession();
  return <>{children}</>;
}

async function loadAuthenticatedCabinet() {
  await requireRequestCabinetEntrySession();
  const model = await loadRequestCabinetViewModel();
  if (model.status === "unauthorized") redirect(sessionRefreshPath("/cabinet"));
  if (model.status === "provider-session-recovery-required") {
    redirect(providerSessionRecoveryPath("/cabinet"));
  }
  return model;
}

async function CabinetActions() {
  const model = await loadAuthenticatedCabinet();
  return <CabinetHeaderActions offers={model.status === "ready" ? model.offers : null} />;
}

async function CabinetContent() {
  return <CabinetPanel model={await loadAuthenticatedCabinet()} />;
}

async function CabinetReferralContent() {
  await requireRequestCabinetEntrySession();
  const model = await loadRequestReferralProgram();
  if (model.status === "error" && model.action === "recover-session") {
    redirect(providerSessionRecoveryPath("/cabinet"));
  }
  return model.status === "ready" ? <ReferralProgramPanel model={model} /> : null;
}

function CabinetLoading() {
  return <CabinetSkeleton label="Загрузка данных кабинета..." />;
}

function LegacyCabinetPage() {
  return (
    <CabinetAccessBoundary>
      <AppShell requireAuth>
        <div className="grid">
          <div className="col-12">
            <PageHeader
              actions={<Suspense fallback={null}><CabinetActions /></Suspense>}
              description="Статус подписки, подключение, устройства и платежи в одном рабочем экране."
              title="Личный кабинет"
            />
          </div>
          <div className="col-12">
            <Suspense fallback={<CabinetLoading />}>
              <CabinetContent />
            </Suspense>
          </div>
          <div className="col-12" id="referral-program">
            <Suspense fallback={null}>
              <CabinetReferralContent />
            </Suspense>
          </div>
        </div>
      </AppShell>
    </CabinetAccessBoundary>
  );
}

type CabinetSearch = Promise<{ native?: string | string[]; plan?: string | string[]; renew?: string | string[] }>;

async function hasPreviewSession(): Promise<boolean> {
  try {
    const incoming = await headers();
    const request = new Request(new URL("/cabinet", getEnv().publicAppUrl), {
      headers: { cookie: incoming.get("cookie") ?? "" },
    });
    const handle = readNativeSessionHandle(request);
    return Boolean(handle && await loadNativeSession(nativeOrigin(), handle));
  } catch {
    return false;
  }
}
async function CabinetProfile({ searchParams }: { searchParams: CabinetSearch }) {
  const { native } = await searchParams;
  if (Array.isArray(native) && native.includes("connect")) notFound();
  if (native !== "connect") return <LegacyCabinetPage />;
  // Explicit native mode does not ever fall through to a different legacy account.
  if (!nativeCabinetReadSessionEnabled() || process.env.CLEAN_PAY_V1_SUBSCRIPTION_LIST !== "true"
    || process.env.CLEAN_PAY_V1_SUBSCRIPTION_CONNECT !== "true") notFound();

  if (!await hasPreviewSession()) notFound();
  if (isolatedReleaseCabinetEnabled(process.env)) {
    const incoming = await headers();
    const request = new Request(new URL("/cabinet", getEnv().publicAppUrl), {
      headers: { cookie: incoming.get("cookie") ?? "" },
    });
    const checkout = await releaseCabinetCheckoutProps(request);
    return <><NativeConnectPreview showDevices={process.env.CLEAN_PAY_V1_SUBSCRIPTION_DEVICES === "true"} />
      {checkout ? <NativeCheckoutFixturePanel {...checkout} /> : null}</>;
  }
  return <NativeConnectPreview showLegacyArchive={process.env.NODE_ENV !== "production" && process.env.CLEAN_PAY_V1_ARCHIVE_STAGING === "true"}
    showDevices={process.env.NODE_ENV !== "production" && process.env.CLEAN_PAY_V1_SUBSCRIPTION_DEVICES === "true"}
    showPaymentPreview={process.env.CLEAN_PAY_V1_PAYMENT_HISTORY === "true"}
    showLimits={process.env.CLEAN_PAY_V1_SUBSCRIPTION_GRACE_LIMITS === "true"}
    showBasePrices={nativeBasePricePreviewEnabled(process.env)}
    showRenewalPrices={nativeRenewalPricePreviewEnabled(process.env)}
    showChangePrices={nativeChangePricePreviewEnabled(process.env)}
    showName={nativeNamePreviewEnabled(process.env)}
    showReferralSummary={nativeReferralPreviewEnabled(process.env)} />;
}

export default function CabinetPage({ searchParams }: { searchParams: CabinetSearch }) {
  if (remnashopV1Enabled(process.env)) return <Suspense fallback={<CabinetLoading />}><V1CabinetPage searchParams={searchParams} /></Suspense>;
  if (!nativeCabinetPreviewEnabled(process.env)) return <LegacyCabinetPage />;
  return <Suspense fallback={<CabinetLoading />}><CabinetProfile searchParams={searchParams}/></Suspense>;
}
