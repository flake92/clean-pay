import { referralAttributionCookieName, verifyReferralAttributionValue } from "@/backend/integrations/referral/referral-attribution";

export function readNativeReferralAttribution(request: Request) {
  if(process.env.NODE_ENV==="production" || process.env.CLEAN_PAY_V1_REFERRAL_ATTRIBUTION!=="true") return null;
  const raw=request.headers.get("cookie");
  if(!raw || raw.length>8192)return null;
  const prefix=referralAttributionCookieName+"=";
  const values=raw.split(";").map(part=>part.trim()).filter(part=>part.startsWith(prefix));
  if(values.length!==1)return null;
  return verifyReferralAttributionValue(values[0].slice(prefix.length));
}
