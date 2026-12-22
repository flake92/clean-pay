import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { redisCommand } from "@/backend/cache/redis";
import { getEnv } from "@/backend/config/env";
import { decryptKeyringSecret, encryptKeyringSecret } from "@/backend/security/crypto";

export const telegramSessionCookie = "__Host-cleanpay-v1-telegram";
const token = z.string().min(1).max(8192).regex(/^[A-Za-z0-9._~-]+$/u);
const cookie = token.max(2048);
const id = z.number().int().positive().safe();
export const nativeTelegramActor = z.object({ id, telegram_id: id });
const recordSchema = z.object({
  accessToken: token, refresh: cookie, csrf: cookie,
  actor: nativeTelegramActor.strict(),
  expiresAt: z.number().int().positive().safe(),
}).strict();
type TelegramSession = z.infer<typeof recordSchema>;
const maxAccessSeconds = 600;
const proofTtlSeconds = 630;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const keyOf = (handle: string) => "clean-pay:v1:telegram-session:" + digest(handle);
const purpose = (origin: URL, key: string) => key + ":" + origin.origin;
const opaque = /^[a-f0-9]{64}$/u;

export function readTelegramSessionHandle(request: Request) {
  const values = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(telegramSessionCookie + "="));
  const handle = values[0]?.slice(telegramSessionCookie.length + 1);
  return values.length === 1 && handle && opaque.test(handle) ? handle : null;
}

export async function reserveTelegramProof(origin: URL, initData: string) {
  const fields = new URLSearchParams(initData);
  const keys = [...fields.keys()];
  if (new Set(keys).size !== keys.length) return false;
  const hash = fields.get("hash"), sent = fields.get("auth_date");
  if (!hash || !opaque.test(hash) || !sent || !/^[0-9]{1,11}$/u.test(sent)) return false;
  const age = Math.floor(Date.now() / 1000) - Number(sent);
  if (age < -30 || age > maxAccessSeconds) return false;
  // This is a local replay marker, not authentication. Stock independently checks the signed proof.
  const key = "clean-pay:v1:telegram-proof:" + digest(origin.origin + "\n" + hash);
  return (await redisCommand(["SET", key, "1", "NX", "EX", proofTtlSeconds])) === "OK";
}

export async function storeTelegramSession(origin: URL, input: Omit<TelegramSession, "expiresAt">, expiresIn: number) {
  if (!Number.isSafeInteger(expiresIn) || expiresIn < 1) return null;
  const seconds = Math.min(maxAccessSeconds, expiresIn);
  const handle = randomBytes(32).toString("hex");
  const key = keyOf(handle);
  const record = recordSchema.parse({ ...input, expiresAt: Date.now() + seconds * 1000 });
  const envelope = encryptKeyringSecret(JSON.stringify(record), getEnv().webRefreshKeyring, purpose(origin, key));
  return (await redisCommand(["SET", key, envelope, "NX", "EX", seconds])) === "OK" ? { handle, seconds } : null;
}

export async function loadTelegramSession(origin: URL, handle: string, consume = false) {
  if (!opaque.test(handle)) return null;
  const key = keyOf(handle);
  const envelope = await redisCommand([consume ? "GETDEL" : "GET", key]);
  if (typeof envelope !== "string" || !envelope.startsWith("v2.") || envelope.length > 20000) return null;
  try {
    const data = recordSchema.parse(JSON.parse(
      decryptKeyringSecret(envelope, getEnv().webRefreshKeyring, purpose(origin, key)).value,
    ));
    return data.expiresAt > Date.now() ? data : null;
  } catch {
    return null;
  }
}
