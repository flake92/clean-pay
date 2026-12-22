type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The one production switch: CLEAN_PAY_REMNASHOP_API=v1 serves the whole site
 * from stock RemnaShop 1.2+. Anything else keeps the fork API. env.ts rejects
 * unknown values and an incomplete v1 configuration at startup.
 */
export function remnashopV1Enabled(env: Environment) {
  return env.CLEAN_PAY_REMNASHOP_API === "v1";
}

/** A rehearsal flag (CLEAN_PAY_V1_<name>) or the complete v1 mode. */
export function nativeFeatureEnabled(env: Environment, name: string) {
  return remnashopV1Enabled(env) || env["CLEAN_PAY_V1_" + name] === "true";
}
