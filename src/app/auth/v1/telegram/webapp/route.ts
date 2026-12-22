import { NextResponse } from "next/server";
import { z } from "zod";
import {
  assertRateLimit, cancelUpstreamResponseBody, closeNativeUpstreamSession, credentialedFetch,
  getEnv, loadTelegramSession, nativeOrigin, nativeSessionCookieOptions, nativeTelegramActor,
  readBoundedResponseText, readNativeCabinetCookies, readTelegramSessionHandle, reserveTelegramProof,
  ServiceError, storeTelegramSession, telegramSessionCookie, validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";

const requestSchema = z.object({ initData: z.string().min(1).max(4096) }).strict();
const access = z.object({
  access_token: z.string().min(1).max(8192).regex(/^[A-Za-z0-9._~-]+$/u),
  expires_in: z.number().int().positive().safe(),
});
const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const enabled = () => process.env.NODE_ENV !== "production" && process.env.CLEAN_PAY_V1_TELEGRAM_WEBAPP === "true";
function reply(code: number, clear = false) {
  const res = new NextResponse(null, { status: code, headers });
  if (clear) res.cookies.set(telegramSessionCookie, "", { ...nativeSessionCookieOptions, maxAge: 0 });
  return res;
}
function guard(request: Request) {
  if (!enabled()) return reply(404);
  if (!validateRequestSource({ headers:request.headers, trustedAppUrl:getEnv().publicAppUrl }).ok) return reply(403);
  if (new URL(request.url).search) return reply(400);
  return null;
}
const signalOf = (request: Request) => AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
async function ownActor(origin: URL, bearer: string, signal: AbortSignal) {
  const upstream = await credentialedFetch(new URL("/api/v1/users/me",origin), {
    method:"GET", headers:{ authorization:"Bearer "+bearer }, cache:"no-store", signal,
  });
  if (upstream.status !== 200) {
    await cancelUpstreamResponseBody(upstream);
    return { status: [401,403].includes(upstream.status) ? 401 : 502 } as const;
  }
  try {
    const actor = nativeTelegramActor.parse(JSON.parse(await readBoundedResponseText(upstream,{maxBytes:32768})));
    return { status:200, actor } as const;
  } catch { return { status:502 } as const; }
}
const same = (l: z.infer<typeof nativeTelegramActor>, r: z.infer<typeof nativeTelegramActor>) =>
  l.id === r.id && l.telegram_id === r.telegram_id;

export async function POST(request: Request) {
  const denied = guard(request);
  if (denied) return denied;
  if (readTelegramSessionHandle(request)) return reply(409);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415);
  let input;
  try {
    input = requestSchema.parse(JSON.parse(await readBoundedResponseText(
      new Response(request.body, { headers:request.headers }), { maxBytes:8192 },
    )));
  } catch { return reply(400); }
  try {
    await assertRateLimit({ action:"v1_telegram_webapp", limit:8, windowSeconds:600 });
    const origin = nativeOrigin();
    if (!await reserveTelegramProof(origin,input.initData)) return reply(401);
    const signal = signalOf(request);
    const upstream = await credentialedFetch(new URL("/api/v1/auth/telegram",origin), {
      method:"POST", headers:{ "content-type":"application/json" }, cache:"no-store", signal,
      body:JSON.stringify({ init_data:input.initData }),
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      return reply([400,401,403,409].includes(upstream.status) ? 401 : 502);
    }
    const cookies = readNativeCabinetCookies(upstream.headers);
    if (!cookies) {
      await cancelUpstreamResponseBody(upstream);
      return reply(502);
    }
    let outcome = reply(502);
    let retained = false;
    try {
      const issued = access.parse(JSON.parse(await readBoundedResponseText(upstream,{maxBytes:16384})));
      const owner = await ownActor(origin,issued.access_token,signal);
      if (owner.status !== 200 || !owner.actor) {
        outcome = reply(owner.status);
      } else {
        const saved = await storeTelegramSession(origin,{...cookies,accessToken:issued.access_token,actor:owner.actor},issued.expires_in);
        if (!saved) outcome = reply(503);
        else {
          outcome = reply(204);
          outcome.cookies.set(telegramSessionCookie,saved.handle,{...nativeSessionCookieOptions,maxAge:saved.seconds});
          retained = true;
        }
      }
    } catch { outcome = reply(502); }
    finally {
      if (!retained) {
        try {
          if (!await closeNativeUpstreamSession(origin,cookies)) outcome = reply(502);
        } catch { outcome = reply(502); }
      }
    }
    return outcome;
  } catch (error) {
    return reply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}

export async function GET(request: Request) {
  const denied = guard(request);
  if (denied) return denied;
  const handle = readTelegramSessionHandle(request);
  if (!handle) return reply(401);
  try {
    const origin = nativeOrigin();
    const state = await loadTelegramSession(origin,handle);
    if (!state) return reply(401,true);
    const owner = await ownActor(origin,state.accessToken,signalOf(request));
    if (owner.status !== 200 || !owner.actor) return reply(owner.status);
    if (!same(state.actor,owner.actor)) return reply(401);
    const current = await loadTelegramSession(origin,handle);
    if (!current || current.accessToken !== state.accessToken || !same(current.actor,state.actor)) return reply(401,true);
    return NextResponse.json({ authenticated:true, method:"telegram" },{headers});
  } catch { return reply(503); }
}

export async function DELETE(request: Request) {
  const denied = guard(request);
  if (denied) return denied;
  if (request.body !== null) return reply(400);
  const handle = readTelegramSessionHandle(request);
  if (!handle) return reply(204,true);
  try {
    const origin = nativeOrigin();
    const state = await loadTelegramSession(origin,handle,true);
    return reply(!state || await closeNativeUpstreamSession(origin,state) ? 204 : 502,true);
  } catch { return reply(503,true); }
}
