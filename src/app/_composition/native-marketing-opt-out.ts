import { cancelUpstreamResponseBody, credentialedFetch, nativeOrigin } from "./remnashop-v1-runtime";

// Stock validates the capability. No ambient browser credentials are forwarded.
export async function sendNativeMarketingOptOut(token: string, cancellation?: AbortSignal) {
  try {
    const url = new URL("/api/v1/unsubscribe", nativeOrigin());
    url.searchParams.set("token", token);
    const timeout = AbortSignal.timeout(5000);
    const response = await credentialedFetch(url, {
      method: "POST",
      cache: "no-store",
      signal: cancellation ? AbortSignal.any([cancellation, timeout]) : timeout,
    });
    await cancelUpstreamResponseBody(response);
    if (response.status === 204) return 204;
    if (response.status === 400 || response.status === 422) return 400;
    if (response.status === 429) return 429;
    return 503;
  } catch {
    return 503;
  }
}
