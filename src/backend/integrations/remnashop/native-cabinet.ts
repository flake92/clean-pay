import { z } from "zod";

import { cancelUpstreamResponseBody, readBoundedJsonFromUnknown } from "../http/upstream-http";
import type { NativeSend } from "./native-checkout";

const id = z.number().int().positive().safe();
const date = z.string().max(40).datetime({ offset: true });
const decimal = z.string().max(48).regex(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u);
const profile = z.object({ id, email: z.string().max(255).nullable(), name: z.string().max(256).nullish() });
const subscriptions = z.object({ items: z.array(z.object({
  id, status: z.enum(["ACTIVE", "LIMITED", "EXPIRED", "DISABLED", "DELETED"]), is_trial: z.boolean(), is_unlimited: z.boolean(),
  expire_at: date, grace_until: date.nullish(), effective_traffic_limit: z.number().int(), effective_device_limit: z.number().int(),
  used_traffic: z.number().nonnegative().nullish(), plan_name: z.string().max(256), plan_id: z.number().int(),
  paused_by_channel_leave: z.boolean(),
})).max(100) });
const orders = z.object({ items: z.array(z.object({
  id, status: z.enum(["PENDING", "PAID", "FAILED", "CANCELED", "REFUNDED"]), final_price: decimal, currency: z.string().max(8),
  purchase_type: z.enum(["NEW", "RENEW", "CHANGE"]), plan_name: z.string().max(256), duration_days: z.number().int(),
  created_at: date.nullable(),
})).max(50) });
const referral = z.object({ referral_code: z.string().max(64).nullable(), points: decimal, bonus_days: z.number().int() });
const trial = z.object({ is_available: z.boolean(), is_free: z.boolean(), plan_name: z.string().max(256).nullish(),
  duration_days: z.number().int().nullish() });
const failure = z.object({ code: z.string().max(80) });

export type NativeOverview = Extract<Awaited<ReturnType<typeof loadNativeOverview>>, { kind: "ready" }>["overview"];

async function read<S extends z.ZodType>(send: NativeSend, path: string, schema: S): Promise<{ status: number; data: z.infer<S> | null }> {
  const response = await send(path, { method: "GET", timeoutMs: 8000 });
  if (response.status !== 200) {
    await cancelUpstreamResponseBody(response);
    return { status: response.status, data: null };
  }
  const parsed = schema.safeParse(await readBoundedJsonFromUnknown(response, { maxBytes: 262144 }));
  return parsed.success ? { status: 200, data: parsed.data } : { status: 502, data: null };
}

/** Profile and subscriptions are the cabinet; the rest may be missing without hiding them. */
export async function loadNativeOverview(send: NativeSend) {
  const optional = <T>(value: Promise<T>) => value.catch(() => ({ status: 503, data: null }));
  const [me, owned, history, invite, trialOffer] = await Promise.all([
    read(send, "/api/v1/users/me", profile),
    read(send, "/api/v1/subscriptions/me", subscriptions),
    optional(read(send, "/api/v1/transactions/me?page=1&page_size=20", orders)),
    optional(read(send, "/api/v1/referrals/me", referral)),
    optional(read(send, "/api/v1/subscriptions/me/trial", trial)),
  ]);
  if (me.status === 401 || owned.status === 401) return { kind: "session_ended" } as const;
  if (!me.data || !owned.data) return { kind: "unavailable" } as const;
  return { kind: "ready", overview: {
    profile: me.data,
    subscriptions: owned.data.items.filter(item => item.status !== "DELETED"),
    orders: history.data?.items ?? null,
    referral: invite.data,
    trial: trialOffer.data?.is_available && trialOffer.data.is_free ? trialOffer.data : null,
  } } as const;
}

/** A change whose refusal RemnaShop explains with a code. */
export async function changeNative(send: NativeSend, method: "POST" | "PATCH" | "DELETE", path: string, body?: object) {
  const response = await send(path, { method, timeoutMs: 20_000, ...(body ? { body } : {}) });
  if (response.status >= 200 && response.status < 300) {
    await cancelUpstreamResponseBody(response);
    return { kind: "done" } as const;
  }
  if (response.status === 401) {
    await cancelUpstreamResponseBody(response);
    return { kind: "session_ended" } as const;
  }
  const reason = failure.safeParse(await readBoundedJsonFromUnknown(response, { maxBytes: 16384 }).catch(() => null));
  return { kind: "refused", code: reason.success ? reason.data.code : response.status === 429 ? "RATE_LIMITED" : "UNAVAILABLE" } as const;
}
