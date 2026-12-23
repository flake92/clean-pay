import { notFound } from "next/navigation";
import { connection } from "next/server";

import { V1Shell } from "@/app/_components/v1-pages";
import { V1OAuthReturn } from "@/app/_components/v1/v1-oauth-return";
import { readOAuthProvider } from "@/app/auth/v1/oauth/login-state";
import { oauthProviderNames } from "@/shared/auth/oauth-providers";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";

/** RemnaShop registers this address with every provider: /login/callback/<provider>. */
export default async function OAuthReturnPage({ params }: { params: Promise<{ provider: string }> }) {
  await connection();
  const provider = readOAuthProvider((await params).provider);
  if (!provider || !remnashopV1Enabled(process.env)) notFound();
  return (
    <V1Shell guest session={null} title="Вход" hint={"Завершаем вход через " + oauthProviderNames[provider] + "."}>
      <V1OAuthReturn provider={provider} />
    </V1Shell>
  );
}
