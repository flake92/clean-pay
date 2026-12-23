import {
  loadSupportViewModel,
  supportPageDescription,
} from "@/application/support/load-support";
import { productionSupportReader } from "@/app/_composition/support-runtime";
import { V1Shell } from "@/app/_components/v1-pages";
import { V1Support } from "@/app/_components/v1/v1-support";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";
import { AppShell } from "@/app/_components/app-shell";
import { PageHeader } from "@/frontend/components/page-header";
import { SupportPanel } from "@/frontend/components/support-panel";

export default function SupportPage() {
  const support = loadSupportViewModel(productionSupportReader);

  if (remnashopV1Enabled(process.env)) {
    return <V1Shell title="Поддержка" icon="headphones"><V1Support support={support} /></V1Shell>;
  }
  return (
    <AppShell>
      <div className="grid max-w-4xl gap-6">
        <PageHeader
          description={supportPageDescription(support)}
          title="Поддержка"
        />
        <SupportPanel support={support} />
      </div>
    </AppShell>
  );
}
