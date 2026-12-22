import { remnashopV1Enabled } from "./remnashop-v1-mode";

export function nativeMarketingUnsubscribeEnabled(env: Readonly<Record<string, string | undefined>>) {
  return remnashopV1Enabled(env) || env.NODE_ENV !== "production" && env.CLEAN_PAY_V1_MARKETING_UNSUBSCRIBE === "true";
}

const nativeMarketingCapability = /^[1-9]\d{0,18}\.[A-Za-z0-9_-]{43}$/u;
export const nativeMarketingOneClickForm = "List-Unsubscribe=One-Click";

export function isNativeMarketingCapability(value: unknown): value is string {
  return typeof value === "string" && nativeMarketingCapability.test(value);
}

export function nativeMarketingCapabilityFromQuery(query: URLSearchParams) {
  const values = [...query];
  return values.length === 1 && values[0][0] === "token" && isNativeMarketingCapability(values[0][1])
    ? values[0][1]
    : null;
}

export const nativeMarketingConfirmationPath = "/unsubscribe?native=marketing";
export const nativeMarketingProofCookie = "__Host-cleanpay-native-marketing-proof";
export const nativeMarketingProofLifetimeSeconds = 600;
const nativeMarketingConfirmationNonce = /^[0-9a-f]{32}$/u;

export function isNativeMarketingConfirmationNonce(value: unknown): value is string {
  return typeof value === "string" && nativeMarketingConfirmationNonce.test(value);
}

export function nativeMarketingNonceFromFragment(fragment: URLSearchParams) {
  const values = [...fragment];
  return values.length === 1 && values[0][0] === "confirm" && isNativeMarketingConfirmationNonce(values[0][1])
    ? values[0][1]
    : null;
}

export function nativeMarketingProofCapability(value: string | undefined, nonce: string) {
  if (!value || !isNativeMarketingConfirmationNonce(nonce) || !value.startsWith(nonce + "~")) return null;
  const token = value.slice(nonce.length + 1);
  return isNativeMarketingCapability(token) ? token : null;
}

export function isNativeMarketingConfirmationView(query: URLSearchParams) {
  return query.size === 1 && query.get("native") === "marketing";
}

export function nativeMarketingLandingDecision(
  env: Readonly<Record<string, string | undefined>>,
  method: string,
  pathname: string,
  query: URLSearchParams,
) {
  if (pathname !== "/unsubscribe" || (method !== "GET" && method !== "HEAD")) return null;
  const enabled = nativeMarketingUnsubscribeEnabled(env);
  if (query.getAll("token").some(isNativeMarketingCapability)) {
    if (!enabled) return { kind: "reject", status: 404 } as const;
    const token = nativeMarketingCapabilityFromQuery(query);
    if (!token || method !== "GET") return { kind: "reject", status: 400 } as const;
    return {
      kind: "redirect",
      token,
    } as const;
  }
  return enabled && method === "GET" && isNativeMarketingConfirmationView(query)
    ? { kind: "render" } as const
    : null;
}