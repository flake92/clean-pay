import { credentialedFetch, nativeOrigin, cancelUpstreamResponseBody, readBoundedResponseText } from "@/app/_composition/remnashop-v1-runtime";
import { readEnabledOAuthProviders } from "@/shared/auth/oauth-providers";
import { decodeNativeEmailAvailability, type NativeEmailAvailability } from "./native-email-availability";

async function loadMethods(): Promise<unknown> {
  try {
    const response = await credentialedFetch(new URL("/api/v1/auth/methods", nativeOrigin()), {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });
    if (response.status !== 200) {
      await cancelUpstreamResponseBody(response);
      return null;
    }
    return JSON.parse(await readBoundedResponseText(response, { maxBytes: 16_384 }));
  } catch {
    return null;
  }
}

export async function loadNativeEmailAvailability(): Promise<NativeEmailAvailability> {
  return decodeNativeEmailAvailability(await loadMethods());
}

export async function loadNativeSignInMethods() {
  const methods = await loadMethods();
  return {
    email: decodeNativeEmailAvailability(methods),
    telegram: Boolean(methods && typeof methods === "object" && "telegram_deeplink" in methods
      && methods.telegram_deeplink === true),
    oauth: readEnabledOAuthProviders(methods),
  };
}
