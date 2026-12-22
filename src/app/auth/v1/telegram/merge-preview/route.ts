import { NextResponse } from "next/server";
import { z } from "zod";

import {
  assertRateLimit, cancelUpstreamResponseBody, credentialedFetch, getEnv, loadTelegramSession,
  nativeMergePreview, nativeOrigin, nativeTelegramActor, readBoundedResponseText, readTelegramSessionHandle,
  saveNativeMergePreview, ServiceError, validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";

const headers = { "cache-control":"private, no-store", "x-content-type-options":"nosniff" };
const fixtureMailbox = /^[a-z0-9][a-z0-9._+-]{0,62}@[a-z0-9][a-z0-9.-]{0,61}\.(?:test|invalid)$/u;
const bodySchema = z.discriminatedUnion("action",[
  z.object({ action:z.literal("code"), email:z.string().regex(fixtureMailbox) }).strict(),
  z.object({ action:z.literal("verify"), email:z.string().regex(fixtureMailbox), code:z.string().regex(/^[0-9]{6}$/u) }).strict(),
]);
const reply = (status: number) => new NextResponse(null,{status,headers});
const sameActor = (l: z.infer<typeof nativeTelegramActor>, r: z.infer<typeof nativeTelegramActor>) =>
  l.id === r.id && l.telegram_id === r.telegram_id;

export async function POST(request: Request) {
  if (process.env.NODE_ENV === "production" || process.env.CLEAN_PAY_V1_TELEGRAM_WEBAPP !== "true" ||
      process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE !== "true") return reply(404);
  try {
    if (!validateRequestSource({headers:request.headers, trustedAppUrl:getEnv().publicAppUrl}).ok) return reply(403);
    if (new URL(request.url).search) return reply(400);
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415);
    const handle = readTelegramSessionHandle(request);
    if (!handle) return reply(401);
    const email = process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_MAILBOX;
    const source = z.coerce.number().int().positive().safe().safeParse(process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_ACTOR);
    const telegram = z.coerce.number().int().positive().safe().safeParse(process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_TELEGRAM);
    const origin = nativeOrigin();
    if (!email || !fixtureMailbox.test(email) || !source.success || !telegram.success ||
        !origin.hostname.endsWith(".test") || origin.origin !== process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_ORIGIN) return reply(503);
    let input;
    try {
      input = bodySchema.parse(JSON.parse(await readBoundedResponseText(
        new Response(request.body,{headers:request.headers}),{maxBytes:1024},
      )));
    } catch { return reply(400); }
    if (input.email !== email) return reply(403);
    await assertRateLimit({action:input.action === "code" ? "v1_telegram_merge_code" : "v1_telegram_merge_verify", limit:6, windowSeconds:600});
    const state = await loadTelegramSession(origin,handle);
    if (!state || state.actor.id !== source.data || state.actor.telegram_id !== telegram.data) return reply(401);
    const signal = AbortSignal.any([request.signal,AbortSignal.timeout(5000)]);
    const authorization = "Bearer " + state.accessToken;
    const getOwner = async () => {
      const me = await credentialedFetch(new URL("/api/v1/users/me",origin),{
        method:"GET",headers:{authorization},cache:"no-store",signal,
      });
      if (me.status !== 200) {
        await cancelUpstreamResponseBody(me);
        return me.status === 401 || me.status === 403 ? 401 : 502;
      }
      try {
        const owner = nativeTelegramActor.parse(JSON.parse(await readBoundedResponseText(me,{maxBytes:32768})));
        return sameActor(owner,state.actor) ? 200 : 401;
      } catch { return 502; }
    };
    const isCurrent = async () => {
      const current = await loadTelegramSession(origin,handle);
      return !!current && current.accessToken === state.accessToken && sameActor(current.actor,state.actor);
    };
    const owner = await getOwner();
    if (owner !== 200) return reply(owner);
    if (!await isCurrent()) return reply(401);
    const path = input.action === "code" ? "/api/v1/users/me/identities/email/code" : "/api/v1/users/me/identities/email/verify";
    const upstream = await credentialedFetch(new URL(path,origin),{
      method:"POST",headers:{authorization,"content-type":"application/json"},cache:"no-store",signal,
      body:JSON.stringify(input.action === "code" ? {email} : {email,code:input.code}),
    });
    if (upstream.status !== (input.action === "code" ? 204 : 200)) {
      await cancelUpstreamResponseBody(upstream);
      return reply([400,401,403,409,429].includes(upstream.status) ? upstream.status : 502);
    }
    if (input.action === "code") {
      await cancelUpstreamResponseBody(upstream);
      return reply(await isCurrent() ? 204 : 401);
    }
    let parsed;
    try {
      parsed = nativeMergePreview.safeParse(JSON.parse(await readBoundedResponseText(upstream,{maxBytes:8192})));
    } catch { return reply(502); }
    // Stock verification is not a dry run for an unoccupied mailbox. Fixture ownership must be
    // independently established before arming this route. Never represent a stock link as preview.
    if (!parsed.success) return reply(502);
    const verified = await getOwner();
    if (verified !== 200) return reply(verified);
    if (!await isCurrent()) return reply(401);
    const saved = await saveNativeMergePreview({
      origin, session:handle, actor:state.actor, sessionExpiresAt:state.expiresAt, email, preview:parsed.data,
    });
    if (!saved) return reply(503);
    return await isCurrent() ? NextResponse.json({status:"merge_required",...saved},{headers}) : reply(401);
  } catch (error) {
    return reply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
