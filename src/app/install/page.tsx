import { V1Shell } from "@/app/_components/v1-pages";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";
import { InstallAppButton } from "@/frontend/components/install-app-button";
import { AuthShell } from "@/frontend/components/auth-shell";
import { getBranding } from "@/shared/branding";

// A prerendered page has no CSP nonce: opened by a direct link, its scripts are
// blocked and the install button stays dead.
export const dynamic = "force-dynamic";

export default function InstallPage() {
  const branding = getBranding();

  const title = `Установить ${branding.name}`;
  const steps = (
    <div className="flex flex-column gap-3 align-items-center text-center">
      <p className="m-0 text-600 line-height-3">
        На Android нажмите кнопку ниже и подтвердите установку. На iPhone подробная инструкция откроется автоматически и покажет все действия в Safari.
      </p>
      <InstallAppButton alwaysVisible />
    </div>
  );
  if (remnashopV1Enabled(process.env)) return <V1Shell title={title} icon="mobile"><section className="cab-card">{steps}</section></V1Shell>;
  return (
    <AuthShell title={title} description={`Добавьте кабинет на главный экран с названием и логотипом ${branding.name}.`}>
      {steps}
    </AuthShell>
  );
}
