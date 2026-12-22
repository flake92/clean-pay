import { normalizeReferralCode } from "@/shared/domain/referrals";
import { isInternalServiceRequest, isInvitePath } from "./proxy-route-policy";

export type RemnashopV1RouteDecision =
  | { kind: "allow" }
  | { kind: "redirect"; to: string }
  | { kind: "missing" };

const pages = new Set([
  "/login", "/cabinet", "/payment/result", "/support", "/install", "/offline", "/manifest.webmanifest",
]);

// Pages of the fork cabinet: bookmarks, installed apps and old letters still open them.
const replacedPages = [
  "/tariffs", "/extend", "/profile", "/referral", "/notifications", "/gift", "/link-account", "/payment",
  "/passkey", "/verify-email", "/unsubscribe", "/purchase",
];

const allow = { kind: "allow" } as const;
const missing = { kind: "missing" } as const;

/**
 * What the site serves in v1 mode. Everything that would still talk to the
 * fork API (its pages, their server actions, its sign-in) is closed here, so
 * no page needs its own guard.
 */
export function remnashopV1RouteDecision(
  method: string, pathname: string, search: URLSearchParams,
): RemnashopV1RouteDecision {
  if (isInternalServiceRequest(pathname, method) || pathname.startsWith("/auth/v1/")) return allow;
  const read = method === "GET" || method === "HEAD";
  if (!read) {
    const unsubscribe = method === "POST"
      && (pathname === "/api/unsubscribe" || (pathname === "/unsubscribe" && search.get("native") === "marketing"));
    return unsubscribe ? allow : missing;
  }
  if (pathname === "/api/health" || pathname.startsWith("/api/health/")) return allow;
  if (pathname === "/") {
    // The bot's own invitation link is https://<cabinet>/?ref=CODE.
    const code = normalizeReferralCode(search.get("ref"));
    return { kind: "redirect", to: code ? "/invite/" + encodeURIComponent(code) : "/cabinet" };
  }
  if (pages.has(pathname) || isInvitePath(pathname)) return allow;
  if (pathname === "/register" || pathname.startsWith("/register/") || pathname === "/auth/telegram/webapp") {
    // Browsers carry the fragment over, and with it Telegram's signed Mini App data.
    return { kind: "redirect", to: "/login" };
  }
  if (replacedPages.some(page => pathname === page || pathname.startsWith(page + "/"))) {
    return { kind: "redirect", to: "/cabinet" };
  }
  return pathname.startsWith("/api/") || pathname.startsWith("/auth/") || pathname.startsWith("/cabinet/")
    ? missing : allow;
}
