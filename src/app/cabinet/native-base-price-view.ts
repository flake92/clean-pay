import { baseCatalog, currency } from "../auth/v1/session/catalog/schema";
import { z } from "zod";

export function nativeBasePricePreviewEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env.NODE_ENV !== "production"
    && env.CLEAN_PAY_V1_BASE_PRICE_PREVIEW === "true"
    && env.CLEAN_PAY_V1_BASE_CATALOG === "true"
    && env.CLEAN_PAY_V1_BASE_QUOTE === "true";
}

export type BaseOffer = {
  plan: string;
  plan_id: number;
  duration_days: number;
  currency: z.infer<typeof currency>;
};
const displayLimit = 40;
const maxIdentifier = 2147483647;
const plainAmount = z.string().regex(/^[0-9]{1,18}(?:\.[0-9]{1,8})?$/u);
const quotePreview = z.object({
  base_price: plainAmount,
  final_price: plainAmount,
  currency,
});
export type BaseQuote = z.infer<typeof quotePreview>;

export function decodeBaseOfferPreview(raw: unknown) {
  const validated = baseCatalog.safeParse(raw);
  if (!validated.success) return null;
  const offers: BaseOffer[] = [];
  let total = 0;
  for (const plan of validated.data.items) {
    if (plan.id > maxIdentifier || !plan.name.trim()) return null;
    const days = new Set<number>();
    for (const duration of plan.durations) {
      if (duration.days > maxIdentifier || days.has(duration.days)) return null;
      days.add(duration.days);
      for (const price of duration.prices) {
        total++;
        if (offers.length < displayLimit) offers.push({
          plan: plan.name,
          plan_id: plan.id,
          duration_days: duration.days,
          currency: price.currency,
        });
      }
    }
  }
  return { offers, total };
}

export function decodeBaseQuotePreview(raw: unknown, offeredCurrency: BaseOffer["currency"]): BaseQuote | null {
  const checked = quotePreview.safeParse(raw);
  return checked.success && checked.data.currency === offeredCurrency ? checked.data : null;
}

export function nativeRenewalPricePreviewEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env.NODE_ENV !== "production"
    && env.CLEAN_PAY_V1_RENEWAL_PRICE_PREVIEW === "true"
    && env.CLEAN_PAY_V1_RENEWAL_CATALOG === "true"
    && env.CLEAN_PAY_V1_RENEWAL_QUOTE === "true";
}

const changeQuotePreview = quotePreview.extend({
  change_credit: plainAmount,
  change_credit_days: z.number().int().nonnegative().safe(),
});
export type ChangeQuote = z.infer<typeof changeQuotePreview>;

export function decodeChangeQuotePreview(raw: unknown, offeredCurrency: BaseOffer["currency"]): ChangeQuote | null {
  const checked = changeQuotePreview.safeParse(raw);
  return checked.success && checked.data.currency === offeredCurrency ? checked.data : null;
}

export function nativeChangePricePreviewEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env.NODE_ENV !== "production"
    && env.CLEAN_PAY_V1_CHANGE_PRICE_PREVIEW === "true"
    && env.CLEAN_PAY_V1_BASE_CATALOG === "true"
    && env.CLEAN_PAY_V1_CHANGE_QUOTE === "true";
}
