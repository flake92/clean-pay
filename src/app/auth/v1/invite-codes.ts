import { nativeSessionCookieOptions, remnashopV1Enabled } from "@/app/_composition/remnashop-v1-runtime";
import { normalizeAdLinkCode } from "@/shared/edge/remnashop-v1-route-policy";
import { readNativeReferralAttribution } from "./email/native-referral-attribution";

export const adLinkCookie = "__Host-cleanpay-v1-ad";
export const adLinkCookieOptions = { ...nativeSessionCookieOptions, maxAge: 30 * 24 * 3600 };

/** Who brought this visitor; RemnaShop ignores codes it does not know. */
export async function readInviteCodes(request: Request, cabinetOrigin: string) {
  const ref = await readNativeReferralAttribution(request, cabinetOrigin);
  const cookies = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(adLinkCookie + "="));
  const ad = remnashopV1Enabled(process.env) && cookies.length === 1
    ? normalizeAdLinkCode(cookies[0].slice(adLinkCookie.length + 1)) : null;
  return { ...(ref ? { ref } : {}), ...(ad ? { ad } : {}) };
}
