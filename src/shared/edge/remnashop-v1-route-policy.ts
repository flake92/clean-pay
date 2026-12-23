import { normalizeReferralCode } from "@/shared/domain/referrals";
import { isInternalServiceRequest, isInvitePath } from "./proxy-route-policy";

export type RemnashopV1RouteDecision =
  | { kind: "allow" }
  | { kind: "redirect"; to: string }
  | { kind: "missing" };

const pages = new Set([
  "/login", "/cabinet", "/tariffs", "/connect", "/referral", "/profile", "/profile/payments", "/notifications",
  "/payment/result", "/support", "/install", "/offline", "/manifest.webmanifest",
]);

const publicPages = new Set(["/support", "/install", "/offline", "/manifest.webmanifest"]);
/** A page of one customer: no cache on the way may keep it. */
export const remnashopV1PrivatePage = (pathname: string) => pages.has(pathname) && !publicPages.has(pathname);

// Pages of the fork cabinet: bookmarks, installed apps and old letters still open them.
const replacedPages = [
  "/tariffs", "/extend", "/profile", "/referral", "/notifications", "/gift", "/link-account", "/payment",
  "/passkey", "/verify-email", "/unsubscribe",
];

export function normalizeAdLinkCode(value: string | null) {
  return value !== null && /^[A-Za-z0-9_-]{1,48}$/u.test(value) ? value : null;
}
/** RemnaShop shares a plan as https://<cabinet>/purchase?plan=CODE. */
export function normalizePlanCode(value: unknown) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/u.test(value) ? value : null;
}

/** A push about an ending subscription opens https://<cabinet>/?sub=ID&renew=1. */
export function normalizeSubscriptionId(value: unknown) {
  return typeof value === "string" && /^[1-9]\d{0,8}$/u.test(value) ? Number(value) : null;
}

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
    // /login sends a signed-in customer on. Only a redirect of ours keeps the fragment with the signed data of a
    // Mini App: the bot's cabinet button opens this page, and /cabinet redirects too late, inside the browser.
    // The bot's own invitation link is https://<cabinet>/?ref=CODE.
    const code = normalizeReferralCode(search.get("ref"));
    const ad = normalizeAdLinkCode(search.get("ad"));
    if (ad) return { kind: "redirect", to: "/auth/v1/ad/" + ad + (code ? "?ref=" + code : "") };
    const renew = search.get("renew") === "1" ? normalizeSubscriptionId(search.get("sub")) : null;
    if (renew) return { kind: "redirect", to: "/tariffs?renew=" + renew };
    return { kind: "redirect", to: code ? "/invite/" + encodeURIComponent(code) : "/login" };
  }
  // RemnaShop's own invitations page, opened by a push; to us it would look like the code "friends".
  if (pathname === "/invite/friends") return { kind: "redirect", to: "/referral" };
  if (pages.has(pathname) || isInvitePath(pathname)) return allow;
  if (pathname === "/register" || pathname.startsWith("/register/") || pathname === "/auth/telegram/webapp") {
    // Browsers carry the fragment over, and with it Telegram's signed Mini App data.
    return { kind: "redirect", to: "/login" };
  }
  if (pathname === "/purchase" || pathname.startsWith("/purchase/")) {
    const plan = normalizePlanCode(search.get("plan"));
    return { kind: "redirect", to: plan ? "/tariffs?plan=" + plan : "/tariffs" };
  }
  if (replacedPages.some(page => pathname === page || pathname.startsWith(page + "/"))) {
    return { kind: "redirect", to: "/cabinet" };
  }
  return pathname.startsWith("/api/") || pathname.startsWith("/auth/") || pathname.startsWith("/cabinet/")
    ? missing : allow;
}
