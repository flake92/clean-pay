import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

import { redisCommand } from "@/backend/cache/redis";
import { getEnv } from "@/backend/config/env";
import { decryptKeyringSecret, encryptKeyringSecret } from "@/backend/security/crypto";

const count = z.number().int().nonnegative().safe();
export const nativeMergePreview = z.object({
  status: z.literal("merge_required"),
  merge_token: z.string().min(1).max(128).regex(/^[A-Za-z0-9._~-]+$/u),
  expires_in: z.number().int().positive().safe(),
  other: z.object({ subscriptions: count, transactions: count, referrals: count }),
});
type Preview = z.infer<typeof nativeMergePreview>;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function saveNativeMergePreview(input: {
  origin: URL; session: string; actor: { id: number; telegram_id: number };
  sessionExpiresAt: number; email: string; preview: Preview;
}) {
  const now = Date.now();
  const seconds = Math.min(input.preview.expires_in, 120, Math.floor((input.sessionExpiresAt - now) / 1000));
  if (seconds < 1) return null;
  const handle = randomBytes(32).toString("hex");
  const key = "clean-pay:v1:telegram-merge-preview:" + digest(handle);
  const scope = digest(JSON.stringify([input.origin.origin, input.session, input.actor.id, input.actor.telegram_id]));
  const envelope = encryptKeyringSecret(JSON.stringify({
    mergeToken: input.preview.merge_token, mailbox: input.email,
    expiresAt: now + seconds * 1000,
  }), getEnv().webRefreshKeyring, key + ":" + scope);
  if (await redisCommand(["SET", key, envelope, "NX", "EX", seconds]) !== "OK") return null;
  return { handle, expiresIn: seconds, other: input.preview.other };
}

const previewRecord = z.object({
  mergeToken: z.string().min(1).max(128).regex(/^[A-Za-z0-9._~-]+$/u),
  mailbox: z.string().min(1).max(255),
  expiresAt: z.number().int().positive().safe(),
}).strict();

export async function loadNativeMergePreview(input: {
  origin: URL; session: string; actor: { id: number; telegram_id: number }; handle: string;
}) {
  if (!/^[a-f0-9]{64}$/u.test(input.handle)) return null;
  const key = "clean-pay:v1:telegram-merge-preview:" + digest(input.handle);
  const scope = digest(JSON.stringify([input.origin.origin, input.session, input.actor.id, input.actor.telegram_id]));
  const envelope = await redisCommand(["GET", key]);
  if (typeof envelope !== "string" || !envelope.startsWith("v2.") || envelope.length > 2048) return null;
  try {
    const data = previewRecord.parse(JSON.parse(
      decryptKeyringSecret(envelope,getEnv().webRefreshKeyring,key+":"+scope).value,
    ));
    const now = Date.now();
    return data.expiresAt > now && data.expiresAt <= now + 120000 ? data : null;
  } catch { return null; }
}
