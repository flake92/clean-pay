import { createHash, randomBytes } from "node:crypto";
import { isolatedReleaseCabinetEnabled, nativeEmailCodeEnabled } from "@/shared/edge/native-cabinet-preview";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";
import { nativeFetch } from "./native-fetch";
import { z } from "zod";
import { redisCommand } from "@/backend/cache/redis";
import { getEnv } from "@/backend/config/env";
import { cancelUpstreamResponseBody, readBoundedResponseText } from "@/backend/integrations/http/upstream-http";
import { decryptKeyringSecret, encryptKeyringSecret } from "@/backend/security/crypto";

export const nativeSessionCookie = "__Host-cleanpay-v1-session";
// Lax: a customer returning from a payment page or a mail link must stay signed in.
// Every state-changing route checks the request Origin itself.
export const nativeSessionCookieOptions = { secure: true, httpOnly: true, sameSite: "lax", path: "/" } as const;
const token = z.string().regex(/^[A-Za-z0-9._~-]+$/u).max(8192);
const cookie = token.max(2048);
const recordSchema = z.object({
  accessToken: token, refresh: cookie, csrf: cookie,
  userId: z.number().int().positive().safe(),
  // null: the customer signed in with Telegram and has no e-mail yet.
  canonicalEmail: z.string().max(255).email().nullable(),
  expiresAt: z.number().int().positive().safe(),
  deadline: z.number().int().positive().safe().optional(),
}).strict();
const issuedSchema = z.object({ access_token: token, expires_in: z.number().int().positive().safe() });
type NativeSession = z.infer<typeof recordSchema>;
const maxAccessLifetimeSeconds = 900;
const refreshSessionSeconds = 3600;
const v1SessionSeconds = 30 * 24 * 3600;
const refreshWindowMs = 60000;

export function nativeSessionEnabled() {
  return process.env.NODE_ENV !== "production"
    && process.env.CLEAN_PAY_V1_REQUEST_CODE === "true"
    && process.env.CLEAN_PAY_V1_NATIVE_SESSION === "true";
}

// The rest of the legacy preview still uses nativeSessionEnabled and stays closed.
export function nativeCabinetReadSessionEnabled() {
  return remnashopV1Enabled(process.env) || nativeSessionEnabled()
    || (isolatedReleaseCabinetEnabled(process.env)
      && nativeEmailCodeEnabled(process.env)
      && process.env.CLEAN_PAY_V1_NATIVE_SESSION === "true");
}

export function nativeRefreshEnabled() {
  return remnashopV1Enabled(process.env)
    || (nativeSessionEnabled() && process.env.CLEAN_PAY_V1_NATIVE_REFRESH === "true");
}

export function nativeOrigin() {
  const origin = new URL(process.env.CLEAN_PAY_V1_API_ORIGIN ?? "");
  if (origin.protocol !== "https:" || origin.href !== origin.origin + "/") throw new Error("Invalid native provider origin");
  return origin;
}

export function readNativeSessionHandle(request: Request) {
  const prefix = nativeSessionCookie + "=";
  const values = (request.headers.get("cookie") ?? "").split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(prefix));
  const handle = values[0]?.slice(prefix.length);
  return values.length === 1 && handle && /^[a-f0-9]{64}$/u.test(handle) ? handle : null;
}

function recordKey(handle: string) {
  return "clean-pay:v1:cabinet-session:" + createHash("sha256").update(handle).digest("hex");
}
function purpose(key: string, origin: URL) {
  return key + ":" + origin.origin;
}

function encode(record: NativeSession, key: string, origin: URL) {
  return encryptKeyringSecret(JSON.stringify(record), getEnv().webRefreshKeyring, purpose(key, origin));
}

function decode(envelope: unknown, key: string, origin: URL) {
  if (typeof envelope !== "string" || !envelope.startsWith("v2.") || envelope.length > 20000) return null;
  try {
    const plaintext = decryptKeyringSecret(envelope, getEnv().webRefreshKeyring, purpose(key, origin)).value;
    const record = recordSchema.parse(JSON.parse(plaintext));
    const deadline = record.deadline ?? record.expiresAt;
    return record.expiresAt <= deadline && deadline > Date.now() ? record : null;
  } catch {
    return null;
  }
}

export async function createNativeSession(
  origin: URL, input: Omit<NativeSession, "expiresAt" | "deadline">, expiresIn: number,
) {
  if (!Number.isSafeInteger(expiresIn) || expiresIn < 1) throw new Error("Invalid native access lifetime");
  const accessSeconds = Math.min(maxAccessLifetimeSeconds, expiresIn);
  const refreshable = nativeRefreshEnabled();
  const seconds = remnashopV1Enabled(process.env) ? v1SessionSeconds
    : refreshable ? refreshSessionSeconds : accessSeconds;
  const handle = randomBytes(32).toString("hex");
  const key = recordKey(handle);
  const now = Date.now();
  const record = recordSchema.parse({
    ...input, expiresAt: now + accessSeconds * 1000, deadline: refreshable ? now + seconds * 1000 : undefined,
  });
  const envelope = encode(record, key, origin);
  if (await redisCommand(["SET", key, envelope, "NX", "EX", seconds]) !== "OK") return null;
  return { handle, seconds };
}

const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/** In v1 mode the server renews the 15-minute access token before anyone needs it. */
async function renewIfDue(origin: URL, handle: string) {
  const key = recordKey(handle);
  const deadline = Date.now() + 6000;
  for (;;) {
    const envelope = await redisCommand(["GET", key]);
    if (typeof envelope !== "string") return;
    if (!envelope.startsWith("refreshing:")) {
      const record = decode(envelope, key, origin);
      if (!record || record.expiresAt - Date.now() > refreshWindowMs) return;
      if (await refreshNativeSession(origin, handle) !== "busy") return;
    }
    // Another request is rotating the token; its result is ours too.
    if (Date.now() >= deadline) return;
    await pause(100);
  }
}

export async function loadNativeSession(origin: URL, handle: string, consume = false) {
  if (!/^[a-f0-9]{64}$/u.test(handle)) return null;
  if (!consume && remnashopV1Enabled(process.env)) await renewIfDue(origin, handle);
  const key = recordKey(handle);
  const envelope = await redisCommand([consume ? "GETDEL" : "GET", key]);
  const record = decode(envelope, key, origin);
  return record && (consume || record.expiresAt > Date.now()) ? record : null;
}

function cabinetHeaders(cookies: Pick<NativeSession, "refresh" | "csrf">) {
  return {
    cookie: "cabinet_refresh_token=" + cookies.refresh + "; cabinet_csrf_token=" + cookies.csrf,
    "x-csrf-token": cookies.csrf,
  };
}

export function readNativeCabinetCookies(headers: Headers) {
  const entries = headers.getSetCookie().map((entry) => entry.split(";", 1)[0]);
  const read = (name: string) => {
    const values = entries.filter((entry) => entry.startsWith(name + "="));
    return values.length === 1 ? cookie.safeParse(values[0].slice(name.length + 1)) : null;
  };
  const refresh = read("cabinet_refresh_token");
  const csrf = read("cabinet_csrf_token");
  return refresh?.success && csrf?.success ? { refresh: refresh.data, csrf: csrf.data } : null;
}

export async function closeNativeUpstreamSession(origin: URL, cookies: Pick<NativeSession, "refresh" | "csrf">) {
  const logout = await nativeFetch(new URL("/api/v1/auth/logout", origin), {
    method: "POST", headers: cabinetHeaders(cookies), cache: "no-store", signal: AbortSignal.timeout(5000),
  });
  await cancelUpstreamResponseBody(logout);
  // Upstream may return 204 even if revocation failed. This only records the response.
  return logout.status === 204;
}

// A pending marker is not a session. GETDEL removes it on logout; neither a
// delayed response nor an expired key can be re-created by compare-and-swap.
const replaceExact = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == "" then return redis.call("DEL", KEYS[1]) end
redis.call("SET", KEYS[1], ARGV[2], "KEEPTTL")
return 1
`;

async function replace(key: string, before: string, after: string) {
  const result = await redisCommand(["EVAL", replaceExact, 1, key, before, after]);
  if (result !== 0 && result !== 1) throw new Error("Unexpected native session update result");
  return result === 1;
}

/** After the customer links or removes an address, support chat must see the new one. */
export async function rememberNativeSessionEmail(origin: URL, handle: string, canonicalEmail: string | null) {
  const key = recordKey(handle);
  // A few tries: the token may be rotating at this very moment.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const current = await redisCommand(["GET", key]);
    if (typeof current !== "string") return false;
    if (!current.startsWith("refreshing:")) {
      const record = decode(current, key, origin);
      if (!record) return false;
      if (record.canonicalEmail === canonicalEmail) return true;
      if (await replace(key, current, encode({ ...record, canonicalEmail }, key, origin))) return true;
    }
    await pause(100);
  }
  return false;
}

export async function refreshNativeSession(origin: URL, handle: string) {
  if (!/^[a-f0-9]{64}$/u.test(handle)) return "missing";
  const key = recordKey(handle);
  const current = await redisCommand(["GET", key]);
  if (typeof current !== "string") return "missing";
  if (current.startsWith("refreshing:")) return "busy";
  const record = decode(current, key, origin);
  if (!record?.deadline) return "missing";
  if (record.expiresAt - Date.now() > refreshWindowMs) return "unchanged";
  const nonce = "refreshing:" + randomBytes(32).toString("hex");
  if (!await replace(key, current, nonce)) return "busy";

  // RemnaShop accepts the previous token again for a short grace window, so an
  // interrupted rotation is retried with it instead of signing the customer out.
  const keepForRetry = async () => {
    if (!remnashopV1Enabled(process.env)) return false;
    try { return await replace(key, nonce, current); } catch { return false; }
  };
  let latest: Pick<NativeSession, "refresh" | "csrf"> = record;
  let committed = false;
  let candidate: string | undefined;
  try {
    // Do not tie a rotating credential to the client's connection lifetime.
    const response = await nativeFetch(new URL("/api/v1/auth/refresh", origin), {
      method: "POST", headers: cabinetHeaders(record), cache: "no-store", signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200) {
      await cancelUpstreamResponseBody(response);
      if (response.status === 401 || response.status === 403) return "missing";
      committed = await keepForRetry();
      return "upstream-error";
    }
    const cookies = readNativeCabinetCookies(response.headers);
    if (!cookies || cookies.refresh === record.refresh) {
      await cancelUpstreamResponseBody(response);
      return "upstream-error";
    }
    latest = cookies;
    const issued = issuedSchema.parse(JSON.parse(await readBoundedResponseText(response, { maxBytes: 32768 })));
    const now = Date.now();
    if (record.deadline <= now) return "missing";
    const next = { ...record, ...cookies, accessToken: issued.access_token,
      expiresAt: Math.min(record.deadline, now + Math.min(maxAccessLifetimeSeconds, issued.expires_in) * 1000) };
    candidate = encode(next, key, origin);
    committed = await replace(key, nonce, candidate);
    return committed ? "refreshed" : "missing";
  } catch {
    if (latest === record) committed = await keepForRetry();
    return "upstream-error";
  } finally {
    if (!committed) {
      // Never restore a token whose rotation outcome is uncertain. If we have
      // the new credential, try to revoke it even if logout raced the refresh.
      try {
        if (!await replace(key, nonce, "") && candidate) await replace(key, candidate, "");
      } catch { /* Redis unavailable; never restore the previous token. */ }
      try { await closeNativeUpstreamSession(origin, latest); } catch { /* Best effort; no proof of revocation. */ }
    }
  }
}
