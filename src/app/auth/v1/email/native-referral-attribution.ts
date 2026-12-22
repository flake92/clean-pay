import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";
import { referralAttributionCookieName, resolveStagingReferralAlias, verifyReferralAttributionValue } from "@/app/_composition/referral-runtime";

export async function readNativeReferralAttribution(request: Request, cabinetOrigin: string) {
  const v1 = remnashopV1Enabled(process.env);
  if(!v1 && (process.env.NODE_ENV==="production" || process.env.CLEAN_PAY_V1_REFERRAL_ATTRIBUTION!=="true")) return null;
  const raw=request.headers.get("cookie");
  if(!raw || raw.length>8192)return null;
  const prefix=referralAttributionCookieName+"=";
  const values=raw.split(";").map(part=>part.trim()).filter(part=>part.startsWith(prefix));
  if(values.length!==1)return null;
  const signedCode = verifyReferralAttributionValue(values[0].slice(prefix.length));
  if (!signedCode || signedCode.length <= 16) return signedCode;
  // The move issues new codes in place of longer ones; there is no owner to credit.
  if (v1) return null;
  return resolveStagingReferralAlias(signedCode, cabinetOrigin);
}
