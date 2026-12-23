import { z } from "zod";

// What the cabinet's own pages read from RemnaShop 1.2: only the fields they show ever reach the browser.
const id = z.number().int().positive().safe();
const date = z.string().max(40).datetime({ offset: true });
const decimal = z.string().max(48).regex(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u);
const total = z.number().int().nonnegative().safe();
const text = z.record(z.string().max(8), z.string().max(2000));

export const notificationFeed = z.object({
  items: z.array(z.object({ id, event_type: z.string().max(80), title: z.string().max(500), body: z.string().max(8000),
    url: z.string().max(2048), created_at: date, read: z.boolean() })).max(200),
  unread_count: total,
});

export const paymentPage = z.object({
  items: z.array(z.object({
    id, status: z.enum(["PENDING", "PAID", "FAILED", "CANCELED", "REFUNDED"]), final_price: decimal, currency: z.string().max(8),
    purchase_type: z.enum(["NEW", "RENEW", "CHANGE"]), plan_name: z.string().max(256), duration_days: z.number().int(),
    created_at: date.nullable(), gateway_type: z.string().max(40).nullish(),
  })).max(50),
  total,
});

export const invitedPage = z.object({
  items: z.array(z.object({ name: z.string().max(256).nullable(), level: z.number().int(), created_at: date,
    reward_amounts: z.record(z.string().max(20), decimal) })).max(100),
  total,
});

export const redeemTargets = z.object({ subscription_ids: z.array(id).max(100) });

export const autoRenewal = z.object({
  subscription_id: id, enabled: z.boolean(), available: z.boolean(), can_disable: z.boolean(), paused: z.boolean(),
  retrying: z.boolean(), payment_pending: z.boolean(), next_payment_at: date.nullish(), amount_limit: decimal.nullish(),
  currency: z.string().max(8).nullish(), duration_days: z.number().int().nullish(),
  terms: z.object({ terms_id: z.string().max(200), summary: z.string().max(4000), text: z.string().max(40_000) }).nullish(),
});

export const legalDocuments = z.object({
  items: z.array(z.object({ kind: z.string().max(40), title: z.string().max(300), body: z.string().max(400_000) })).max(20),
});

/** Documents the customer has to agree to before going on. */
export const pendingDocuments = z.object({
  items: z.array(z.object({ revision_id: id, kind: z.string().max(40), title: z.string().max(300), body: z.string().max(400_000) })).max(20),
  is_update: z.boolean(),
});

/** One-time invitations of RemnaShop 1.3 that nobody has used yet. */
export const invitationLinks = z.object({ items: z.array(z.object({ token: z.string().regex(/^[A-Za-z0-9]{1,16}$/u), expires_at: date })).max(100) });

export const savedMethods = z.object({ items: z.array(z.object({
  id, kind: z.string().max(40).nullable(), last4: z.string().max(4).nullable(),
  expiry_month: z.number().int().nullable(), expiry_year: z.number().int().nullable(),
  auto_renew_subscription_ids: z.array(id).max(100),
})).max(100) });

/** A button of the guide may open an app or a shop page, never run a script here. */
export const safeAppTemplate = (value: string) => /^[a-z][a-z0-9+.-]{1,40}:\/\//iu.test(value)
  && !/^(?:javascript|data|vbscript|file|blob):/iu.test(value);
const guideButton = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("external"), label: text, url: z.string().max(2048).regex(/^https:\/\//u) }),
  z.object({ kind: z.literal("deep_link"), label: text, template: z.string().max(2048).refine(safeAppTemplate),
    encode: z.enum(["raw", "component"]) }),
  z.object({ kind: z.literal("copy_link"), label: text }),
]);
export const connectGuide = z.object({ platforms: z.array(z.object({
  id: z.string().max(20),
  apps: z.array(z.object({ id: z.string().max(80), name: z.string().max(80), featured: z.boolean(),
    steps: z.array(z.object({ title: text, body: text.nullable(), icon: z.string().max(20),
      // One unsupported button must not take the whole guide away.
      buttons: z.array(z.unknown()).max(10).transform(list => list.flatMap(item => {
        const button = guideButton.safeParse(item);
        return button.success ? [button.data] : [];
      })) })).max(10) })).max(30),
})).max(12) });
export type ConnectGuide = z.infer<typeof connectGuide>;
