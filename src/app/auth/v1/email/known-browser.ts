/**
 * RemnaShop 1.3 marks a browser that has signed in by e-mail and keeps its codes
 * and attempts apart, so a stranger's wrong guesses cannot lock the owner out.
 * The mark opens nothing by itself.
 */
export const knownBrowserCookie = "__Host-cleanpay-v1-known";
export const knownBrowserCookieOptions = { secure: true, httpOnly: true, sameSite: "strict", path: "/", maxAge: 180 * 24 * 3600 } as const;

const upstreamName = "cabinet_email_device=";
const mark = /^\d{1,12}\.[a-f0-9]{64}$/u;
function only(entries: string[], prefix: string) {
  const values = entries.filter(entry => entry.startsWith(prefix)).map(entry => entry.slice(prefix.length));
  return values.length === 1 && mark.test(values[0]) ? values[0] : null;
}

/** The header that shows the shop this browser's mark. */
export function knownBrowserHeaders(request: Request): { cookie?: string } {
  const value = only((request.headers.get("cookie") ?? "").split(";").map(part => part.trim()), knownBrowserCookie + "=");
  return value ? { cookie: upstreamName + value } : {};
}
export const issuedBrowserMark = (upstream: Headers) => only(upstream.getSetCookie().map(entry => entry.split(";", 1)[0]), upstreamName);
