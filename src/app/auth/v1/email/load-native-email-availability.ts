import { credentialedFetch, nativeOrigin, cancelUpstreamResponseBody, readBoundedResponseText } from "@/app/_composition/remnashop-v1-runtime";
import { decodeNativeEmailAvailability, type NativeEmailAvailability } from "./native-email-availability";

export async function loadNativeEmailAvailability(): Promise<NativeEmailAvailability> {
  try {
    const response = await credentialedFetch(new URL("/api/v1/auth/methods", nativeOrigin()), {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });
    if (response.status !== 200) {
      await cancelUpstreamResponseBody(response);
      return { kind: "unavailable" };
    }
    return decodeNativeEmailAvailability(JSON.parse(await readBoundedResponseText(response, { maxBytes: 16_384 })));
  } catch {
    return { kind: "unavailable" };
  }
}
