import { headers } from "next/headers";

import { getEnv } from "@/backend/config/env";
import { credentialedFetch, type CredentialedRequestInit } from "@/backend/integrations/http/upstream-http";
import { getTrustedClientIp } from "@/backend/observability/audit";

/**
 * RemnaShop rate-limits and records sign-ins by client address. Without its
 * cabinet proxy secret every customer looks like this one server and shares a
 * single per-minute budget, so the secret vouches for the real address.
 */
async function customerHeaders(): Promise<Record<string, string>> {
  const secret = process.env.CLEAN_PAY_V1_PROXY_SECRET;
  if (!secret) return {};
  try {
    const incoming = await headers();
    const ip = getTrustedClientIp(incoming, getEnv().trustedProxyHops);
    const agent = incoming.get("user-agent");
    return {
      "x-cabinet-proxy-secret": secret,
      ...(ip ? { "x-cabinet-client-ip": ip } : {}),
      ...(agent ? { "user-agent": agent.slice(0, 512) } : {}),
    };
  } catch {
    // Outside a request (readiness, scripts) there is no customer to vouch for.
    return {};
  }
}

export async function nativeFetch(input: URL, init: CredentialedRequestInit = {}) {
  const extra = await customerHeaders();
  return credentialedFetch(input, Object.keys(extra).length === 0 ? init : {
    ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), ...extra },
  });
}
