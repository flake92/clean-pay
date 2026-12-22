import { z } from "zod";

import { cancelUpstreamResponseBody, readBoundedJsonFromUnknown } from "../http/upstream-http";
import type { NativeSend } from "./native-checkout";

/** Sign-in methods of the customer: RemnaShop proves, links and merges, we only relay. */
const root = "/api/v1/users/me/identities";
const kind = z.enum(["TELEGRAM", "EMAIL", "GOOGLE", "YANDEX"]);
const identities = z.object({ items: z.array(z.object({
  kind, linked: z.boolean(), label: z.string().max(256).nullable(), editable: z.boolean(),
})).max(8) });
const count = z.number().int().nonnegative();
const linkResult = z.object({
  status: z.enum(["linked", "already_linked", "merge_required"]),
  merge_token: z.string().min(1).max(128).nullish(),
  other: z.object({ subscriptions: count, transactions: count }).nullish(),
}).refine(value => value.status !== "merge_required" || Boolean(value.merge_token && value.other));
const ticket = z.object({
  bot_url: z.string().max(256).regex(/^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\?start=[A-Za-z0-9_-]{1,128}$/u),
  token: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  expires_in: z.number().int().positive().max(3600),
});
const failure = z.object({ code: z.string().max(80) });

export type LinkResult = z.infer<typeof linkResult>;
type Refused = { kind: "session_ended" } | { kind: "refused"; code: string };

export async function callNative<S extends z.ZodType>(
  send: NativeSend, path: string, schema: S, body?: object,
): Promise<{ kind: "done"; data: z.infer<S> } | Refused> {
  const response = await send(path, body ? { method: "POST", timeoutMs: 15_000, body } : { method: "GET", timeoutMs: 8000 });
  if (response.status === 401) {
    await cancelUpstreamResponseBody(response);
    return { kind: "session_ended" };
  }
  const answer = await readBoundedJsonFromUnknown(response, { maxBytes: 32768 }).catch(() => null);
  if (response.status === 200) {
    const parsed = schema.safeParse(answer);
    return parsed.success ? { kind: "done", data: parsed.data } : { kind: "refused", code: "UNAVAILABLE" };
  }
  if (response.status === 429) return { kind: "refused", code: "RATE_LIMITED" };
  const reason = failure.safeParse(answer);
  return { kind: "refused", code: response.status < 500 && reason.success ? reason.data.code : "UNAVAILABLE" };
}

export const listIdentities = (send: NativeSend) => callNative(send, root, identities);

export const verifyEmailLink = (send: NativeSend, email: string, code: string) =>
  callNative(send, root + "/email/verify", linkResult, { email, code });

export const startTelegramLink = (send: NativeSend) =>
  callNative(send, root + "/telegram/deeplink", ticket, { confirm_in_bot: true });

/** result is null until the customer answers in the bot. */
export const readTelegramLink = (send: NativeSend, token: string) =>
  callNative(send, root + "/telegram/actions/check", z.object({ result: linkResult.nullish() }), { token });
