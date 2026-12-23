import { NextResponse } from "next/server";

import { getEnv } from "@/app/_composition/platform-runtime";
import { setReferralAttributionCookie } from "@/app/_composition/referral-runtime";
import { credentialedFetch, nativeOrigin, readBoundedResponseText } from "@/app/_composition/remnashop-v1-runtime";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";
import { normalizeReferralCode } from "@/shared/domain/referrals";

const registrationDestination = "/register?redirect_to=%2Ftariffs";

/** RemnaShop 1.3 can hand out one-time links. Only its clear "no" counts: a silent or older shop spoils no invitation. */
async function spentInvitation(code: string) {
  if (!/^[A-Za-z0-9]{1,16}$/u.test(code)) return false;
  try {
    const answer = await credentialedFetch(new URL("/api/v1/referrals/links/" + code, nativeOrigin()), {
      method: "GET", cache: "no-store", signal: AbortSignal.timeout(2000),
    });
    const body: unknown = JSON.parse(await readBoundedResponseText(answer, { maxBytes: 1024 }));
    return answer.status === 200 && typeof body === "object" && body !== null && "valid" in body && body.valid === false;
  } catch { return false; }
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const code = normalizeReferralCode((await params).code);
  if (!code) {
    return new NextResponse("Not found", {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  }

  const v1 = remnashopV1Enabled(process.env);
  if (v1 && await spentInvitation(code)) {
    return NextResponse.redirect(new URL("/login?invite=spent", getEnv().publicAppUrl), { status: 303, headers: { "cache-control": "no-store" } });
  }
  const response = NextResponse.redirect(
    new URL(v1 ? "/login" : registrationDestination, getEnv().publicAppUrl),
    303,
  );
  response.headers.set("cache-control", "no-store");
  setReferralAttributionCookie(response, code);
  return response;
}
