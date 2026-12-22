import { createHash } from "node:crypto";

import { loadLegacyPaymentHistory } from "@/application/payments/load-legacy-payment-history";
import { stagingLegacyArchiveStore } from "@/backend/integrations/remnashop/staging-legacy-archive-store";
import {
  getEnv, loadNativeSession, nativeOrigin, nativeSessionEnabled, readBoundedResponseText, readNativeSessionHandle,
  validateRequestSource,
} from "./remnashop-v1-runtime";

const reply = (status: number) => new Response(null, { status, headers: { "cache-control": "private, no-store" } });

export async function readStagingLegacyHistory(request: Request) {
  if (!nativeSessionEnabled() || process.env.CLEAN_PAY_V1_ARCHIVE_STAGING !== "true") return reply(404);
  try {
    if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
    if (new URL(request.url).search) return reply(400);
    const handle = readNativeSessionHandle(request);
    if (!handle) return reply(401);
    if (request.body !== null) {
      try { await readBoundedResponseText(new Response(request.body, { headers: request.headers }), { maxBytes: 0 }); }
      catch { return reply(400); }
    }

    const store = stagingLegacyArchiveStore();
    if (!store) return reply(503);
    const origin = nativeOrigin();
    const authenticate = async () => {
      if (request.signal.aborted) return null;
      const session = await loadNativeSession(origin, handle);
      if (!session) return null;
      return {
        nativeAccountId: session.userId,
        sessionFence: createHash("sha256").update(JSON.stringify([
          origin.origin, session.userId, session.accessToken, session.canonicalEmail, session.expiresAt,
        ])).digest("hex"),
      };
    };
    const result = await loadLegacyPaymentHistory({
      authenticate,
      readBoundRows: store.readBoundRows,
      authorizeRelease: async (actor, stamp) => {
        const sameSession = async () => {
          const current = await authenticate();
          return current?.nativeAccountId === actor.nativeAccountId && current.sessionFence === actor.sessionFence;
        };
        if (!await sameSession()) return "session-closed";
        if (!await store.isCurrent(actor.nativeAccountId, stamp)) return "archive-stale";
        return await sameSession() ? "current" : "session-closed";
      },
    });
    if (result.status !== "read-only") return reply(result.status === "not_authenticated" ? 401 : 503);
    return Response.json(result, { headers: { "cache-control": "private, no-store" } });
  } catch {
    return reply(503);
  }
}
