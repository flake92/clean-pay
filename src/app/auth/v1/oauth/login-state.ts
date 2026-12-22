import { z } from "zod";

import { oauthProviders, type OAuthProvider } from "@/shared/auth/oauth-providers";

export const oauthLoginCookie = "__Host-cleanpay-v1-oauth-login";
/** RemnaShop keeps its side of a sign-in for ten minutes. */
export const oauthLoginSeconds = 600;
export const oauthLoginRecord = z.object({ provider: z.enum(oauthProviders), binding: z.string().min(1) });
/** The random value itself: it works once and is useless without the code only the provider hands out. */
export const oauthLoginKey = (proof: string) => "clean-pay:v1:oauth-login:" + proof;

export function readOAuthProvider(value: string): OAuthProvider | null {
  return oauthProviders.find(provider => provider === value) ?? null;
}

export function readOAuthLoginProof(request: Request) {
  const values = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(oauthLoginCookie + "="));
  const value = values[0]?.slice(oauthLoginCookie.length + 1);
  return values.length === 1 && value && /^[a-f0-9]{64}$/u.test(value) ? value : null;
}
