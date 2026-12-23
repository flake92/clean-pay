import { z } from "zod";

import { cancelUpstreamResponseBody, readBoundedJsonFromUnknown } from "../http/upstream-http";
import type { NativeSend } from "./native-checkout";

const id = z.number().int().positive().safe();
const date = z.string().max(40).datetime({ offset: true });
const decimal = z.string().max(48).regex(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u);
const percent = z.number().int().min(0).max(100).optional();
const profile = z.object({ id, email: z.string().max(255).nullable(), name: z.string().max(256).nullish(),
  personal_discount: percent, purchase_discount: percent, loyalty_discount: percent });
const subscriptions = z.object({ items: z.array(z.object({
  id, status: z.enum(["ACTIVE", "LIMITED", "EXPIRED", "DISABLED", "DELETED"]), is_trial: z.boolean(), is_unlimited: z.boolean(),
  expire_at: date, grace_until: date.nullish(), effective_traffic_limit: z.number().int(), effective_device_limit: z.number().int(),
  used_traffic: z.number().nonnegative().nullish(), plan_name: z.string().max(256), plan_id: z.number().int(),
  paused_by_channel_leave: z.boolean(), traffic_limit_strategy: z.string().max(40).optional(),
  // RemnaShop 1.3: an admin's pause. A new kind of reason must not take the whole list away.
  held: z.boolean().optional(), hold_until: date.nullish(), hold_reason: z.string().max(40).nullish(), hold_comment: z.string().max(2000).nullish(),
})).max(100) });
const reward = z.enum(["POINTS", "EXTRA_DAYS"]);
const order = z.object({
  id, status: z.enum(["PENDING", "PAID", "FAILED", "CANCELED", "REFUNDED"]), final_price: decimal, currency: z.string().max(8),
  purchase_type: z.enum(["NEW", "RENEW", "CHANGE"]), plan_name: z.string().max(256), duration_days: z.number().int(),
  created_at: date.nullable(),
});
const orders = z.object({ items: z.array(order).max(50) });
const referral = z.object({ referral_code: z.string().max(64).nullable(), points: decimal, bonus_days: z.number().int(),
  counts_by_level: z.record(z.string(), z.number().int().nonnegative()).optional(),
  program: z.object({
    enabled: z.boolean(), reward_type: reward, reward_strategy: z.string().max(40), accrual_strategy: z.string().max(40),
    reward_amounts: z.record(z.string(), decimal), max_level: z.number().int(),
    invitee_reward_type: reward, invitee_reward_amount: z.number().int(),
    invitee_reward_trigger: z.string().max(40).optional(), link_mode: z.string().max(40).optional(), invite_max_active: z.number().int().optional(),
  }).optional().catch(undefined) });
const shop = z.object({
  max_active_subscriptions: z.number().int().nullable(), payments_enabled: z.boolean(),
  device_single_reset_enabled: z.boolean(), device_all_reset_enabled: z.boolean(), link_reset_enabled: z.boolean(),
  device_all_reset_changes_link: z.boolean().optional(),
  referral_reset_enabled: z.boolean(), bot_username: z.string().max(64).nullable(), channel_url: z.string().max(512).nullable(),
  support_telegram: z.string().max(64).nullable(), support_url: z.string().max(512).nullable(),
});
const unread = z.object({ unread_count: z.number().int().nonnegative() });
const trial = z.object({ is_available: z.boolean(), is_free: z.boolean(), plan_name: z.string().max(256).nullish(),
  duration_days: z.number().int().nullish() });
const failure = z.object({ code: z.string().max(80) });

export type NativeOverview = Extract<Awaited<ReturnType<typeof loadNativeOverview>>, { kind: "ready" }>["overview"];

export async function readNative<S extends z.ZodType>(send: NativeSend, path: string, schema: S,
): Promise<{ status: number; data: z.infer<S> | null }> {
  const response = await send(path, { method: "GET", timeoutMs: 8000 });
  if (response.status !== 200) {
    await cancelUpstreamResponseBody(response);
    return { status: response.status, data: null };
  }
  const parsed = schema.safeParse(await readBoundedJsonFromUnknown(response, { maxBytes: 262144 }));
  return parsed.success ? { status: 200, data: parsed.data } : { status: 502, data: null };
}

/** Profile and subscriptions are the cabinet; the rest may be missing without hiding them. */
export async function loadNativeOverview(send: NativeSend, withOrders = true) {
  const optional = <T>(value: Promise<T>) => value.catch(() => ({ status: 503, data: null }));
  const [me, owned, history, invite, trialOffer, rules, feed] = await Promise.all([
    readNative(send, "/api/v1/users/me", profile),
    readNative(send, "/api/v1/subscriptions/me", subscriptions),
    withOrders ? optional(readNative(send, "/api/v1/transactions/me?page=1&page_size=20", orders)) : null,
    optional(readNative(send, "/api/v1/referrals/me", referral)),
    optional(readNative(send, "/api/v1/subscriptions/me/trial", trial)),
    optional(readNative(send, "/api/v1/shop/public-settings", shop)),
    optional(readNative(send, "/api/v1/notifications/me", unread)),
  ]);
  if (me.status === 401 || owned.status === 401) return { kind: "session_ended" } as const;
  if (!me.data || !owned.data) return { kind: "unavailable" } as const;
  return { kind: "ready", overview: {
    profile: me.data,
    subscriptions: owned.data.items.filter(item => item.status !== "DELETED"),
    orders: history?.data?.items ?? null,
    referral: invite.data,
    trial: trialOffer.data?.is_available && trialOffer.data.is_free ? trialOffer.data : null,
    shop: rules.data,
    unread: feed.data?.unread_count ?? 0,
  } } as const;
}

/** A change whose refusal RemnaShop explains with a code. */
export async function changeNative(send: NativeSend, method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: object) {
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
