"use server";

import { cookies, headers } from "next/headers";

import { sendNativeMarketingOptOut } from "@/app/_composition/native-marketing-opt-out";
import {
  isNativeMarketingConfirmationNonce,
  nativeMarketingProofCapability,
  nativeMarketingProofCookie,
  nativeMarketingUnsubscribeEnabled,
} from "@/shared/edge/native-marketing-unsubscribe";
import { validateRequestSource } from "@/shared/edge/proxy-mutation-policy";

export async function nativeMarketingUnsubscribeAction(nonce: unknown) {
  if (!nativeMarketingUnsubscribeEnabled(process.env)) return 404;
  const source = validateRequestSource({
    headers: await headers(),
    trustedAppUrl: process.env.NEXT_PUBLIC_APP_URL,
    trustedAliasOrigins: process.env.NEXT_PUBLIC_APP_ALIAS_ORIGINS,
  });
  if (!source.ok) return 403;
  if (!isNativeMarketingConfirmationNonce(nonce)) return 400;
  const jar = await cookies();
  const proof = jar.get(nativeMarketingProofCookie)?.value;
  const token = nativeMarketingProofCapability(proof, nonce);
  if (!token) return 400;
  const status = await sendNativeMarketingOptOut(token);
  if (status === 204 || status === 400) {
    // Don't erase a proof from a different tab or overwrite the host's scope.
    jar.set(nativeMarketingProofCookie, "", { secure: true, httpOnly: true, sameSite: "strict", path: "/", maxAge: 0 });
  }
  return status;
}
