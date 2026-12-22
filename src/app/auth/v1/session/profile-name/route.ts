import { NextResponse } from "next/server";
import { z } from "zod";
import { canonicalV1Email } from "../../email/canonical-email";
import {
  assertRateLimit, cancelUpstreamResponseBody, credentialedFetch, getEnv, loadNativeSession,
  nativeOrigin, nativeSessionEnabled, readBoundedResponseText, readNativeSessionHandle,
  ServiceError, validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";
import { nativeNamePreviewEnabled, nativeOwnName } from "@/shared/edge/native-name-preview";

const input = z.object({ name: nativeOwnName }).strict();
const projected = z.object({
  id: z.number().int().positive().safe(), email: z.string().email().max(255), name: z.string().min(1).max(512),
});
const headers = { "cache-control": "no-store" };
const reply = (status: number) => new NextResponse(null, { status, headers });

async function processOwnName(request: Request, mode: "read" | "write") {
  if (!nativeNamePreviewEnabled(process.env) || !nativeSessionEnabled()) return reply(404);
  if (!validateRequestSource({ headers: request.headers, trustedAppUrl: getEnv().publicAppUrl }).ok) return reply(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return reply(401);
  if (new URL(request.url).search) return reply(400);
  let name: string | null = null;
  try {
    if (mode === "write") {
      if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415);
      name = input.parse(JSON.parse(await readBoundedResponseText(
        new Response(request.body, { headers: request.headers }), { maxBytes: 1024 },
      ))).name;
    } else if (request.body !== null) {
      await readBoundedResponseText(new Response(request.body, { headers: request.headers }), { maxBytes: 0 });
    }
  } catch { return reply(400); }
  try {
    const origin = nativeOrigin();
    const session = await loadNativeSession(origin, handle);
    if (!session) return reply(401);
    const stillCurrent = async () => {
      const current = await loadNativeSession(origin, handle);
      return current?.accessToken === session.accessToken && current.userId === session.userId
        && current.canonicalEmail === session.canonicalEmail;
    };
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
    const url = new URL("/api/v1/users/me", origin);
    const authorization = "Bearer " + session.accessToken;
    const upstream = (method: "GET" | "PATCH", value?: string) => credentialedFetch(url, {
      method, signal, cache: "no-store", headers: value === undefined ? { authorization }
        : { authorization, "content-type": "application/json" },
      ...(value === undefined ? {} : { body: JSON.stringify({ name: value }) }),
    });
    const readOwn = async (response: Response) => {
      if (response.status !== 200) {
        await cancelUpstreamResponseBody(response);
        return { status: response.status === 401 || response.status === 403 ? 401 : 502 } as const;
      }
      try {
        const data = projected.parse(JSON.parse(await readBoundedResponseText(response, { maxBytes: 32768 })));
        if (data.id !== session.userId || canonicalV1Email(data.email) !== session.canonicalEmail) return { status: 401 } as const;
        return { status: 200, name: data.name } as const;
      } catch { return { status: 502 } as const; }
    };
    if (name !== null) {
      await assertRateLimit({ action: "v1_cabinet_name", sessionId: String(session.userId), limit: 6, windowSeconds: 60 });
    }
    const before = await readOwn(await upstream("GET"));
    if (before.status !== 200) return reply(before.status);
    if (!await stillCurrent()) return reply(401);
    if (name === null || name === before.name) return NextResponse.json({ name: before.name }, { headers });
    const changed = await readOwn(await upstream("PATCH", name));
    if (changed.status !== 200) return reply(changed.status);
    if (!await stillCurrent()) return reply(401);
    const after = await readOwn(await upstream("GET"));
    if (after.status !== 200) return reply(after.status);
    if (!await stillCurrent()) return reply(401);
    if (after.name !== changed.name) return reply(502);
    return NextResponse.json({ name: after.name }, { headers });
  } catch (error) {
    return reply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}

export function POST(request: Request) {
  return processOwnName(request, "read");
}

export function PATCH(request: Request) {
  return processOwnName(request, "write");
}
