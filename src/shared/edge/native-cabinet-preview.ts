import { remnashopV1Enabled } from "./remnashop-v1-mode";

const stagingAppOrigin = "https://pay.ci.clean-pay.dev";
const stagingUpstreamOrigin = "https://remnashop-cabinet.test:8443";
type NativeCabinetEnvironment = Readonly<Record<string, string | undefined>>;

function isExactOrigin(value: string | undefined, expected: string) {
  return value === expected || value === expected + "/";
}

/** Release-image fixture only. Neither production hosts nor arbitrary upstreams can opt in. */
export function isolatedReleaseCabinetEnabled(env: NativeCabinetEnvironment) {
  return env.NODE_ENV === "production"
    && env.CLEAN_PAY_V1_ISOLATED_RELEASE_CABINET === "true"
    && isExactOrigin(env.APP_URL, stagingAppOrigin)
    && isExactOrigin(env.NEXT_PUBLIC_APP_URL, stagingAppOrigin)
    && isExactOrigin(env.CLEAN_PAY_V1_API_ORIGIN, stagingUpstreamOrigin);
}

export function nativeEmailCodeEnabled(env: NativeCabinetEnvironment) {
  return remnashopV1Enabled(env) || (env.CLEAN_PAY_V1_REQUEST_CODE === "true"
    && (env.NODE_ENV !== "production" || isolatedReleaseCabinetEnabled(env)));
}

export function nativeCabinetPreviewEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env.CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW === "true"
    && (env.NODE_ENV !== "production" || isolatedReleaseCabinetEnabled(env));
}

export function needsNativeCabinetServerGate(
  env: Readonly<Record<string, string | undefined>>,
  method: string,
  pathname: string,
  searchParams: URLSearchParams,
): boolean {
  return nativeCabinetPreviewEnabled(env) && (method === "GET" || method === "HEAD")
    && pathname === "/cabinet" && searchParams.getAll("native").includes("connect");
}

/** Pass only the isolated POST to its server-side native session and source checks. */
export function needsReleaseCabinetCheckoutGate(env: NativeCabinetEnvironment, method: string, pathname: string) {
  return method === "POST" && pathname === "/cabinet/checkout/rehearsal"
    && env.CLEAN_PAY_V1_ISOLATED_RELEASE_CHECKOUT === "true"
    && isolatedReleaseCabinetEnabled(env);
}
