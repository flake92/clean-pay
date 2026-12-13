import { createHash, createHmac } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  assertRateLimit, cancelUpstreamResponseBody, claimNativeMergeConfirmation, credentialedFetch, getEnv,
  loadNativeMergePreview, loadTelegramSession, nativeOrigin, nativeTelegramActor, readBoundedResponseText,
  readTelegramSessionHandle, recordNativeMergeDispatchOutcome, ServiceError, validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";

const headers = { "cache-control":"private, no-store", "x-content-type-options":"nosniff" };
const hex = /^[a-f0-9]{64}$/u;
const bodySchema = z.object({ handle:z.string().regex(hex) }).strict();
const fixtureMailbox = /^[a-z0-9][a-z0-9._+-]{0,62}@[a-z0-9][a-z0-9.-]{0,61}\.(?:test|invalid)$/u;
const profile = nativeTelegramActor.extend({ email:z.string().nullable() });
const reply = (status: number) => new NextResponse(null,{status,headers});
const json = (status: number, label: string) => NextResponse.json({status:label},{status,headers});
const sameActor = (l: z.infer<typeof nativeTelegramActor>, r: z.infer<typeof nativeTelegramActor>) =>
  l.id === r.id && l.telegram_id === r.telegram_id;

export async function POST(request: Request) {
  if (process.env.NODE_ENV === "production" || process.env.CLEAN_PAY_V1_TELEGRAM_WEBAPP !== "true" ||
      process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE !== "true" ||
      process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_CONFIRM_FIXTURE !== "true") return reply(404);

  let claim: { attemptHash: string; pairHash: string } | undefined;
  try {
    if (!validateRequestSource({headers:request.headers,trustedAppUrl:getEnv().publicAppUrl}).ok) return reply(403);
    if (new URL(request.url).search) return reply(400);
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return reply(415);
    const session = readTelegramSessionHandle(request);
    if (!session) return reply(401);
    const mailbox = process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_MAILBOX;
    const source = z.coerce.number().int().positive().safe().safeParse(process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_ACTOR);
    const telegram = z.coerce.number().int().positive().safe().safeParse(process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_TELEGRAM);
    const journalKey = process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_JOURNAL_KEY;
    const origin = nativeOrigin();
    if (!mailbox || !fixtureMailbox.test(mailbox) || !source.success || !telegram.success ||
        !journalKey || !hex.test(journalKey) || !origin.hostname.endsWith(".test") ||
        origin.origin !== process.env.CLEAN_PAY_V1_TELEGRAM_MERGE_FIXTURE_ORIGIN) return reply(503);
    let input;
    try {
      input = bodySchema.parse(JSON.parse(await readBoundedResponseText(
        new Response(request.body,{headers:request.headers}),{maxBytes:512},
      )));
    } catch { return reply(400); }
    await assertRateLimit({action:"v1_telegram_merge_confirm",limit:4,windowSeconds:600});
    const state = await loadTelegramSession(origin,session);
    if (!state || state.actor.id !== source.data || state.actor.telegram_id !== telegram.data) return reply(401);
    const preview = await loadNativeMergePreview({origin,session,actor:state.actor,handle:input.handle});
    if (!preview || preview.mailbox !== mailbox) return reply(409);
    const signal = AbortSignal.any([request.signal,AbortSignal.timeout(8000)]);
    const authorization = "Bearer " + state.accessToken;
    const isCurrent = async () => {
      const current = await loadTelegramSession(origin,session);
      return !!current && current.accessToken === state.accessToken && sameActor(current.actor,state.actor);
    };
    const me = await credentialedFetch(new URL("/api/v1/users/me",origin),{
      method:"GET",headers:{authorization},cache:"no-store",signal,
    });
    if (me.status !== 200) {
      await cancelUpstreamResponseBody(me);
      return reply(me.status === 401 || me.status === 403 ? 401 : 502);
    }
    const before = profile.safeParse(JSON.parse(await readBoundedResponseText(me,{maxBytes:32768})));
    if (!before.success || !sameActor(before.data,state.actor)) return reply(401);
    if (before.data.email !== null || !await isCurrent() || preview.expiresAt <= Date.now()) return reply(409);
    const id = {
      attemptHash:createHash("sha256").update("clean-pay:v1:telegram-merge-attempt\0"+input.handle).digest("hex"),
      pairHash:createHmac("sha256",Buffer.from(journalKey,"hex")).update(JSON.stringify([
        "clean-pay:v1:telegram-merge-pair",origin.origin,state.actor.id,mailbox,
      ])).digest("hex"),
    };
    // A DB error may mean a claim was committed. Do not send unless the insert explicitly succeeds.
    if (!await claimNativeMergeConfirmation(id)) return json(409,"already_claimed");
    claim = id;
    signal.throwIfAborted();
    if (!await isCurrent() || preview.expiresAt <= Date.now()) throw new Error("Native scope is no longer current");
    const upstream = await credentialedFetch(new URL("/api/v1/users/me/merge",origin),{
      method:"POST",headers:{authorization,"content-type":"application/json"},cache:"no-store",signal,
      body:JSON.stringify({merge_token:preview.mergeToken}),
    });
    if (upstream.status !== 200) {
      await cancelUpstreamResponseBody(upstream);
      throw new Error("Unconfirmed native response");
    }
    const after = profile.safeParse(JSON.parse(await readBoundedResponseText(upstream,{maxBytes:32768})));
    if (!after.success || !sameActor(after.data,state.actor) || after.data.email !== mailbox ||
        !await recordNativeMergeDispatchOutcome(claim,"ACKNOWLEDGED")) throw new Error("Unconfirmed native merge");
    return json(200,"acknowledged");
  } catch (error) {
    if (claim) {
      // CLAIMED remains a durable pair fence if the uncertainty write itself fails.
      try { await recordNativeMergeDispatchOutcome(claim,"UNCERTAIN"); } catch { /* no retry or promotion */ }
      return json(202,"uncertain");
    }
    return reply(error instanceof ServiceError && error.status === 429 ? 429 : 503);
  }
}
