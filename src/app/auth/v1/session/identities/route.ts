import { z } from "zod";
import { canonicalV1Email } from "@/app/auth/v1/email/canonical-email";
import {
  cancelUpstreamResponseBody, credentialedFetch, getEnv, loadNativeSession,
  nativeOrigin, nativeSessionEnabled, readBoundedResponseText, readNativeSessionHandle,
  validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";

const profile = z.object({ id: z.number().int().positive().safe(), email: z.string().email().max(255).nullable() });
const kind = z.enum(["EMAIL", "TELEGRAM", "GOOGLE", "YANDEX"]);
const identities = z.object({
  items: z.array(z.object({ kind, linked: z.boolean(), editable: z.boolean() })).max(4),
  total: z.number().int().min(0).max(4),
}).refine(({ items, total }) => total === items.length && new Set(items.map(item => item.kind)).size === total);
const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const reply = (status: number) => new Response(null, { status, headers });

export async function POST(request: Request) {
  if (
    process.env.NODE_ENV === "production"
    || !nativeSessionEnabled()
    || process.env.CLEAN_PAY_V1_IDENTITY_SUMMARY !== "true"
  ) return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  if (new URL(request.url).search || request.body !== null) return reply(400);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return reply(401);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    const read = (path: "/api/v1/users/me" | "/api/v1/users/me/identities") => credentialedFetch(new URL(path, origin), {
      method: "GET", headers: { authorization: "Bearer " + session.accessToken }, cache: "no-store", signal,
    });
    const deny = async (response: Response) => {
      await cancelUpstreamResponseBody(response);
      return reply(response.status === 401 || response.status === 403 ? 401 : 502);
    };
    const owner = await read("/api/v1/users/me");
    if (owner.status !== 200) return await deny(owner);
    let account;
    try {
      account = profile.safeParse(JSON.parse(await readBoundedResponseText(owner, { maxBytes: 32768 })));
    } catch { return reply(502); }
    if (!account.success) return reply(502);
    if (account.data.id !== session.userId || account.data.email === null
      || canonicalV1Email(account.data.email) !== session.canonicalEmail) return reply(401);

    const upstream = await read("/api/v1/users/me/identities");
    if (upstream.status !== 200) return await deny(upstream);
    let list;
    try {
      list = identities.safeParse(JSON.parse(await readBoundedResponseText(upstream, { maxBytes: 16384 })));
    } catch { return reply(502); }
    if (!list.success) return reply(502);

    const current = await loadNativeSession(origin, handle);
    if (!current || current.accessToken !== session.accessToken || current.userId !== session.userId
      || current.canonicalEmail !== session.canonicalEmail) return reply(401);
    return Response.json({ items: list.data.items }, { headers });
  } catch {
    return reply(503);
  }
}
