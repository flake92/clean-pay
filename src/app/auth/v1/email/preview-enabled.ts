import { isolatedReleaseCabinetEnabled, nativeCabinetPreviewEnabled } from "@/shared/edge/native-cabinet-preview";

export function nativeEmailPreviewEnabled(env: Readonly<Record<string, string | undefined>>) {
  return nativeCabinetPreviewEnabled(env)
    && env.CLEAN_PAY_V1_EMAIL_UI_PREVIEW === "true"
    && env.CLEAN_PAY_V1_REQUEST_CODE === "true"
    && env.CLEAN_PAY_V1_NATIVE_SESSION === "true"
    && env.CLEAN_PAY_V1_SUBSCRIPTION_LIST === "true"
    && env.CLEAN_PAY_V1_SUBSCRIPTION_CONNECT === "true"
    && (env.TURNSTILE_ENABLED !== "true" || isolatedReleaseCabinetEnabled(env));
}
