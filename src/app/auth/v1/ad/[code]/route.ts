import { NextResponse } from "next/server";

import { setReferralAttributionCookie } from "@/app/_composition/referral-runtime";
import { getEnv, remnashopV1Enabled } from "@/app/_composition/remnashop-v1-runtime";
import { normalizeReferralCode } from "@/shared/domain/referrals";
import { normalizeAdLinkCode } from "@/shared/edge/remnashop-v1-route-policy";
import { adLinkCookie, adLinkCookieOptions } from "../../invite-codes";

/** RemnaShop shares advertising links as https://<cabinet>/?ad=CODE. */
export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }) {
  const code = normalizeAdLinkCode((await params).code);
  if (!remnashopV1Enabled(process.env) || !code) return new NextResponse(null, { status: 404, headers: { "cache-control": "no-store" } });
  const response = NextResponse.redirect(new URL("/login", getEnv().publicAppUrl), 303);
  response.headers.set("cache-control", "no-store");
  response.cookies.set(adLinkCookie, code, adLinkCookieOptions);
  const ref = normalizeReferralCode(new URL(request.url).searchParams.get("ref"));
  if (ref) setReferralAttributionCookie(response, ref);
  return response;
}
