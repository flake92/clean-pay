import { z } from "zod";

const safeInt = z.number().int().safe();
export const currency = z.enum(["USD", "XTR", "RUB"]);
export const decimal = z.string().max(48).regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/);
const price = z.object({ currency, price: decimal, discounted_price: decimal.nullable() });
const duration = z.object({
  days: safeInt.nonnegative(),
  prices: z.array(price).min(1).max(3),
}).refine(row => new Set(row.prices.map(value => value.currency)).size === row.prices.length);
const plan = z.object({
  id: safeInt.positive(),
  name: z.string().min(1).max(256),
  type: z.enum(["TRAFFIC", "DEVICES", "BOTH", "UNLIMITED"]),
  is_trial: z.literal(false),
  description: z.string().max(4000).nullish(),
  badge: z.string().max(40).nullish(),
  traffic_limit: safeInt.nonnegative().optional(),
  device_limit: safeInt.nonnegative().optional(),
  traffic_limit_strategy: z.string().max(40).optional(),
  discount_percent: z.number().int().min(0).max(100).optional(),
  discount_ends_at: z.string().max(40).nullish(),
  durations: z.array(duration).min(1).max(50),
});
export const baseCatalog = z.object({
  items: z.array(plan).max(100),
  total: safeInt.nonnegative(),
  anchor_currency: currency,
}).refine(value => value.total === value.items.length
  && new Set(value.items.map(row => row.id)).size === value.items.length);
