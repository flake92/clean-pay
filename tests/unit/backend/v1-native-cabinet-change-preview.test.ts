import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { NativeConnectPreview } from "@/app/cabinet/native-connect-preview";
import { decodeChangeQuotePreview, nativeChangePricePreviewEnabled } from "@/app/cabinet/native-base-price-view";

const env = { NODE_ENV: "development", CLEAN_PAY_V1_CHANGE_PRICE_PREVIEW: "true",
  CLEAN_PAY_V1_BASE_CATALOG: "true", CLEAN_PAY_V1_CHANGE_QUOTE: "true" };
const quote = { base_price: "85.00", final_price: "85.00", currency: "RUB",
  change_credit: "0", change_credit_days: 70 };

describe("read-only plan change estimate", () => {
  it("is independently opt-in and disabled in production", () => {
    expect(nativeChangePricePreviewEnabled({})).toBe(false);
    expect(nativeChangePricePreviewEnabled(env)).toBe(true);
    expect(nativeChangePricePreviewEnabled({ ...env, NODE_ENV: "production" })).toBe(false);
    for (const key of ["CLEAN_PAY_V1_CHANGE_PRICE_PREVIEW", "CLEAN_PAY_V1_BASE_CATALOG", "CLEAN_PAY_V1_CHANGE_QUOTE"])
      expect(nativeChangePricePreviewEnabled({ ...env, [key]: "false" })).toBe(false);
  });
  it("preserves zero money and positive days independently, strips unknown fields", () => {
    expect(decodeChangeQuotePreview({ ...quote, raw_provider_data: "not projected" }, "RUB")).toEqual(quote);
  });
  it("rejects malformed or out-of-scope quote", () => {
    expect(decodeChangeQuotePreview(quote, "USD")).toBeNull();
    for (const value of [-1, 0.5, "70", Number.MAX_SAFE_INTEGER + 1, undefined])
      expect(decodeChangeQuotePreview({ ...quote, change_credit_days: value }, "RUB")).toBeNull();
    expect(decodeChangeQuotePreview({ ...quote, change_credit: "-1" }, "RUB")).toBeNull();
    expect(decodeChangeQuotePreview({ ...quote, change_credit: 0 }, "RUB")).toBeNull();
  });
  it("never renders estimate actions before any owned subscriptions are loaded", () => {
    const html = renderToStaticMarkup(createElement<{ showChangePrices?: boolean }>(NativeConnectPreview, { showChangePrices: true }));
    expect(html).not.toContain("Рассчитать смену");
    expect(html).not.toContain("Купить");
    expect(html).not.toContain("Оплатить");
  });
});
