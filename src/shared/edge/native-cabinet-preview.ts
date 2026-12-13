export function nativeCabinetPreviewEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env.NODE_ENV !== "production" && env.CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW === "true";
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
