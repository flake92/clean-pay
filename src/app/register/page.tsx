import Link from "next/link";
import { NativeEmailPreview } from "@/app/auth/v1/email/native-email-preview";
import { nativeEmailPreviewEnabled } from "@/app/auth/v1/email/preview-enabled";

import { AuthTurnstileProvider, LoginForm } from "@/frontend/components/auth-forms";
import { AuthShell } from "@/frontend/components/auth-shell";
import { safeRedirectPath } from "@/shared/auth/redirect-policy";

export const dynamic = "force-dynamic";

export default async function RegisterPage({
  searchParams,
}: {
  searchParams: Promise<{ redirect_to?: string | string[]; native?: string | string[] }>;
}) {
  const turnstileEnabled = process.env.TURNSTILE_ENABLED === "true";
  const turnstileSiteKey = process.env.TURNSTILE_SITE_KEY;
  const params = await searchParams;
  const rawRedirect = Array.isArray(params.redirect_to)
    ? params.redirect_to[0]
    : params.redirect_to;
  const redirectTo = safeRedirectPath(rawRedirect) ?? "/cabinet";

  const nativePreview = nativeEmailPreviewEnabled(process.env);
  if (nativePreview && params.native === "email") {
    return (
      <AuthShell title="Вход по коду" description="Тестовый кабинет RemnaShop. Используйте адрес тестового аккаунта.">
        <NativeEmailPreview />
      </AuthShell>
    );
  }

  return (
    <AuthTurnstileProvider enabled={turnstileEnabled} siteKey={turnstileSiteKey}>
      <AuthShell
        description="Создайте e-mail аккаунт для оплаты и управления подпиской."
        title="Регистрация"
      >
        <LoginForm redirectTo={redirectTo} />
        {nativePreview ? <Link href="/register?native=email">Тестовый вход по коду</Link> : null}
      </AuthShell>
    </AuthTurnstileProvider>
  );
}
