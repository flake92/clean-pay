import { NextResponse } from "next/server";
import { z } from "zod";

import { canonicalV1Email } from "@/app/auth/v1/email/canonical-email";
import { readNative } from "@/backend/integrations/remnashop/native-cabinet";
import type { CheckoutStore, NativeSend } from "@/backend/integrations/remnashop/native-checkout";
import {
  assertRateLimit, credentialedFetch, getEnv, loadNativeSession, nativeOrigin, readBoundedResponseText,
  readNativeSessionHandle, redisCommand, rememberNativeSessionEmail, remnashopV1Enabled, ServiceError, validateRequestSource,
} from "./remnashop-v1-runtime";

const headers = { "cache-control": "private, no-store" };
export const nativeReply = (status: number, body?: object) => body
  ? NextResponse.json(body, { status, headers }) : new NextResponse(null, { status, headers });

export type NativeRouteContext<T> = {
  input: T; userId: number; send: NativeSend;
  /** Copies the shop's current address into our session; the shop stays the source of truth. */
  syncEmail(): Promise<void>;
};
const owner = z.object({ id: z.number().int(), email: z.string().max(255).nullable() });

/** A JSON POST of the signed-in customer. The upstream token never leaves the server. */
export function nativeSessionRoute<S extends z.ZodType>(
  options: { schema: S; action: string; limit: number },
  handle: (context: NativeRouteContext<z.infer<S>>) => Promise<Response>,
) {
  return async (request: Request): Promise<Response> => {
    if (!remnashopV1Enabled(process.env)) return nativeReply(404);
    if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return nativeReply(403);
    const cookie = readNativeSessionHandle(request);
    if (!cookie) return nativeReply(401);
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return nativeReply(415);
    let input: z.infer<S>;
    try {
      input = options.schema.parse(JSON.parse(await readBoundedResponseText(
        new Response(request.body, { headers: request.headers }), { maxBytes: 4096 },
      )));
    } catch { return nativeReply(400); }
    try {
      const origin = nativeOrigin();
      const session = await loadNativeSession(origin, cookie);
      if (!session) return nativeReply(401);
      await assertRateLimit({ action: options.action, sessionId: String(session.userId), limit: options.limit, windowSeconds: 60 });
      const send: NativeSend = (path, init) => credentialedFetch(new URL(path, origin), {
        // Not tied to the browser: closing the tab must not lose an order's answer.
        method: init.method, cache: "no-store", signal: AbortSignal.timeout(init.timeoutMs),
        headers: { authorization: "Bearer " + session.accessToken,
          ...(init.body ? { "content-type": "application/json" } : {}) },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      });
      return await handle({
        input, userId: session.userId, send,
        syncEmail: async () => {
          // The change itself is already made; a missed copy only leaves the old address in support chat.
          try {
            const answer = await send("/api/v1/users/me", { method: "GET", timeoutMs: 5000 });
            const me = owner.parse(JSON.parse(await readBoundedResponseText(answer, { maxBytes: 32768 })));
            if (me.id === session.userId) {
              await rememberNativeSessionEmail(origin, cookie, me.email === null ? null : canonicalV1Email(me.email));
            }
          } catch { /* see above */ }
        },
      });
    } catch (error) {
      return nativeReply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
    }
  };
}

export const checkoutStore: CheckoutStore = {
  reserve: async (key, value, seconds) => await redisCommand(["SET", key, value, "NX", "EX", seconds]) === "OK",
  read: async (key) => {
    const value = await redisCommand(["GET", key]);
    return typeof value === "string" ? value : null;
  },
  write: async (key, value, seconds) => { await redisCommand(["SET", key, value, "EX", seconds]); },
  remove: async (key) => { await redisCommand(["DEL", key]); },
};

export function nativeChangeReply(result: { kind: "done" | "session_ended" } | { kind: "refused"; code: string }) {
  if (result.kind === "refused") return nativeReply(409, { code: result.code });
  return nativeReply(result.kind === "done" ? 204 : 401);
}

/** A page of the cabinet: one read of the shop, cut down to the fields of the answer's schema. */
export function nativeReadRoute<S extends z.ZodType, A extends z.ZodType<object>>(
  options: { schema: S; action: string; limit: number; path: (input: z.infer<S>) => string; answer: A },
) {
  return nativeSessionRoute(options, async ({ input, send }) => {
    const result = await readNative(send, options.path(input), options.answer);
    if (result.data) return nativeReply(200, result.data);
    return nativeReply(result.status === 401 ? 401 : result.status === 404 ? 404 : 502);
  });
}
