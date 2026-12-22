import { z } from "zod";
import { canonicalV1Email } from "@/app/auth/v1/email/canonical-email";
import {
  cancelUpstreamResponseBody, credentialedFetch, loadNativeSession, nativeOrigin,
  readBoundedResponseText, readNativeSessionHandle,
} from "@/app/_composition/remnashop-v1-runtime";

const identity = z.object({
  id: z.number().int().min(1).max(2147483647),
  email: z.string().email().max(255),
});

type Resolution =
  | { ok: false; status: 401 | 502 }
  | { ok: true; accountId: number; origin: string; stillCurrent: () => Promise<boolean> };

/** Call only after the route-specific nonproduction and trusted-source gates. */
export async function resolveVerifiedNativeGiftActor(request: Request): Promise<Resolution> {
  const handle = readNativeSessionHandle(request);
  if (!handle) return { ok: false, status: 401 };
  const origin = nativeOrigin();
  const session = await loadNativeSession(origin, handle);
  if (!session) return { ok: false, status: 401 };
  // The staged native session was issued by successful mailbox OTP, and the
  // stock profile must still identify the same native account and mailbox.
  const upstream = await credentialedFetch(new URL("/api/v1/users/me", origin), {
    method: "GET", headers: { authorization: "Bearer " + session.accessToken },
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]), cache: "no-store",
  });
  if (upstream.status !== 200) {
    await cancelUpstreamResponseBody(upstream);
    return { ok: false, status: upstream.status === 401 || upstream.status === 403 ? 401 : 502 };
  }
  let profile;
  try {
    profile = identity.safeParse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 32768 })));
  } catch {
    return { ok: false, status: 502 };
  }
  if (!profile.success) return { ok: false, status: 502 };
  if (profile.data.id !== session.userId || canonicalV1Email(profile.data.email) !== session.canonicalEmail) {
    return { ok: false, status: 401 };
  }
  const stillCurrent = async () => {
    const current = await loadNativeSession(origin, handle);
    return current?.userId === session.userId && current.canonicalEmail === session.canonicalEmail
      && current.accessToken === session.accessToken;
  };
  if (!await stillCurrent()) return { ok: false, status: 401 };
  return { ok: true, accountId: session.userId, origin: origin.origin, stillCurrent };
}
