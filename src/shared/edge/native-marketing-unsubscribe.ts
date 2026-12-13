export function nativeMarketingUnsubscribeEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env.NODE_ENV !== "production" && env.CLEAN_PAY_V1_MARKETING_UNSUBSCRIBE === "true";
}
