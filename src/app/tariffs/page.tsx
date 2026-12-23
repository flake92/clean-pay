import { V1TariffsPage } from "@/app/_components/v1-pages";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";
import { AppShell } from "@/app/_components/app-shell";
import { PageHeader } from "@/frontend/components/page-header";
import { TariffsPanel } from "@/frontend/components/tariffs-panel";
import { getBranding } from "@/shared/branding";
import { loadTariffsViewModel } from "@/application/subscriptions/load-tariffs";
import { requestSubscriptionCatalog } from "@/app/_composition/request-scoped-readers";
import { providerSessionRecoveryPath } from "@/shared/auth/session-navigation";
import { redirect } from "next/navigation";

export default async function TariffsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (remnashopV1Enabled(process.env)) return <V1TariffsPage searchParams={searchParams} />;
  const branding = getBranding();
  const model = await loadTariffsViewModel(requestSubscriptionCatalog);
  if (model.status === "error" && model.action === "recover-session") {
    redirect(providerSessionRecoveryPath("/tariffs"));
  }

  return (
    <AppShell>
      <div className="flex flex-column gap-6">
        <PageHeader
          description={`Доступные тарифы, длительности и способы оплаты загружаются для ${branding.name}.`}
          title="Тарифы"
        />
        <TariffsPanel model={model} />
      </div>
    </AppShell>
  );
}
