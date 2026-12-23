import Link from "next/link";
import { V1LoginPage } from "@/app/_components/v1-pages";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";
import { NativeEmailPreview } from "@/app/auth/v1/email/native-email-preview";
import { loadNativeEmailAvailability } from "@/app/auth/v1/email/load-native-email-availability";
import { nativeEmailPreviewEnabled } from "@/app/auth/v1/email/preview-enabled";

import { AuthTurnstileProvider, LoginForm, TelegramLoginButton } from "@/frontend/components/auth-forms";
import { AuthShell } from "@/frontend/components/auth-shell";
import { safeRedirectPath } from "@/shared/auth/redirect-policy";

export const dynamic = "force-dynamic";

function firstSearchParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function loginError(auth: string | undefined) {
  if (auth === "telegram_processing") {
    return "Вход через Telegram ещё обрабатывается. Подождите немного и повторите переход.";
  }
  if (auth === "telegram_recovery_required") {
    return "Вход через Telegram остановился после безопасной проверки. Повторите вход; если проблема сохраняется, обратитесь в поддержку.";
  }
  return auth === "telegram_failed"
    ? "Не удалось завершить вход через Telegram. Повторите попытку или войдите по e-mail."
    : null;
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{
    native?: string | string[];
    ended?: string | string[];
    invite?: string | string[];
    auth?: string | string[];
    redirect_to?: string | string[];
  }>;
}) {
  const turnstileEnabled = process.env.TURNSTILE_ENABLED === "true";
  const turnstileSiteKey = process.env.TURNSTILE_SITE_KEY;
  const params = await searchParams;
  const rawRedirect = firstSearchParam(params.redirect_to);
  const redirectTo = safeRedirectPath(rawRedirect) ?? "/cabinet";
  const initialError = loginError(firstSearchParam(params.auth));

  if (remnashopV1Enabled(process.env)) return <V1LoginPage redirectTo={redirectTo} ended={params.ended !== undefined} spentInvite={params.invite === "spent"} />;

  const nativePreview = nativeEmailPreviewEnabled(process.env);
  if (nativePreview && params.native === "email") {
    const availability = await loadNativeEmailAvailability();
    return (
      <AuthShell title="Вход по коду" description="Тестовый кабинет RemnaShop. Используйте адрес тестового аккаунта.">
        {availability.kind === "available" ? (
          <NativeEmailPreview turnstileSiteKey={availability.turnstileSiteKey} />
        ) : (
          <>
            <p role="status">{availability.kind === "unsupported-challenge"
              ? "Проверка безопасности RemnaShop пока не поддерживается в тестовом входе."
              : "Сейчас вход по коду недоступен."}</p>
            <Link href="/login">Вернуться к обычному входу</Link>
          </>
        )}
      </AuthShell>
    );
  }

  return (
    <AuthTurnstileProvider enabled={turnstileEnabled} siteKey={turnstileSiteKey}>
      <AuthShell
        description="Введите e-mail. Если аккаунт уже есть, покажем вход по паролю или быстрый вход. Если аккаунта нет, создадим его."
        footer={<TelegramLoginButton redirectTo={redirectTo} />}
        title="Вход"
      >
        <LoginForm initialError={initialError} redirectTo={redirectTo} />
        {nativePreview ? <Link href="/login?native=email">Тестовый вход по коду</Link> : null}
      </AuthShell>
    </AuthTurnstileProvider>
  );
}
