import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getEnv, nativeSessionEnabled } from "@/app/_composition/remnashop-v1-runtime";
import { resolveVerifiedNativeGiftActor } from "@/app/auth/v1/session/gifts/verified-actor";
import { StagingGiftPanel } from "@/frontend/components/staging-gift-panel";
import { fixtureGiftUiConfig } from "./fixture-ui-config";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function StagingGiftPage() {
  const config = fixtureGiftUiConfig(process.env);
  if (!config || !nativeSessionEnabled()) notFound();
  const incoming = await headers();
  const request = new Request(new URL("/gift/staging", getEnv().publicAppUrl), {
    headers: { cookie: incoming.get("cookie") ?? "" },
  });
  const actor = await resolveVerifiedNativeGiftActor(request);
  if (!actor.ok || !await actor.stillCurrent()) notFound();
  return <main className="p-4">
    <h1>Подарок: тестовый стенд</h1>
    <p>Реальных списаний и изменений подписок нет.</p>
    <StagingGiftPanel checkout={actor.accountId === config.buyerId ? config.checkout : null} />
  </main>;
}
