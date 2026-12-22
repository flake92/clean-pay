import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NativeConnectPreview } from "@/app/cabinet/native-connect-preview";
import { decodeBaseOfferPreview, decodeBaseQuotePreview, nativeBasePricePreviewEnabled } from "@/app/cabinet/native-base-price-view";

const p = (id = 5, name = "Тестовый тариф", days = 30) => ({
  id, name, type: "BOTH", is_trial: false,
  durations: [{ days, prices: [{ currency: "RUB", price: "300.00", discounted_price: "270.00" }] }],
});
const c = (...items: ReturnType<typeof p>[]) => ({ items, total: items.length, anchor_currency: "RUB" });
const enabled = { CLEAN_PAY_V1_BASE_PRICE_PREVIEW: "true", CLEAN_PAY_V1_BASE_CATALOG: "true", CLEAN_PAY_V1_BASE_QUOTE: "true" };

describe("read-only base price preview", () => {
  it("uses separate opt-in gates and production stays off", () => {
    expect(nativeBasePricePreviewEnabled({ ...enabled, NODE_ENV: "development" })).toBe(true);
    expect(nativeBasePricePreviewEnabled({ ...enabled, NODE_ENV: "production" })).toBe(false);
    for (const key of Object.keys(enabled)) expect(nativeBasePricePreviewEnabled({ ...enabled, [key]: "" })).toBe(false);
  });
  it("renders no estimate without opt-in and never an order action", () => {
    expect(renderToStaticMarkup(createElement(NativeConnectPreview, {}))).not.toContain("Рассчитать");
    const html = renderToStaticMarkup(createElement<{ showBasePrices?: boolean }>(NativeConnectPreview, { showBasePrices: true }));
    expect(html).toContain("Показать тарифы");
    expect(html).not.toContain("Купить");
    expect(html).not.toContain("Оплатить");
  });
  it("projects only allowed selection, not browsable price or extra fields", () => {
    expect(decodeBaseOfferPreview(c({ ...p() }))).toEqual({
      offers: [{ plan: "Тестовый тариф", plan_id: 5, duration_days: 30, currency: "RUB" }], total: 1,
    });
  });
  it("rejects ambiguous or out-of-range values", () => {
    expect(decodeBaseOfferPreview(c(p(), p()))).toBeNull();
    expect(decodeBaseOfferPreview(c(p(2147483648)))).toBeNull();
    const item = p();
    expect(decodeBaseOfferPreview(c({ ...item, durations: [...item.durations, ...item.durations] }))).toBeNull();
  });
  it("bounds displayed offers without silently misreporting total", () => {
    expect(decodeBaseOfferPreview(c(...Array.from({ length: 42 }, (_, i) => p(i + 1))))).toMatchObject({ total: 42 });
    expect(decodeBaseOfferPreview(c(...Array.from({ length: 42 }, (_, i) => p(i + 1))))?.offers).toHaveLength(40);
    expect(decodeBaseOfferPreview(c())).toEqual({ offers: [], total: 0 });
  });
  it("keeps precise decimal strings but denies currency drift and odd amounts", () => {
    const reply = { base_price: "300.00", final_price: "270.00", currency: "RUB" };
    expect(decodeBaseQuotePreview({ ...reply, raw_payment_link: "hidden" }, "RUB")).toEqual(reply);
    expect(decodeBaseQuotePreview(reply, "USD")).toBeNull();
    expect(decodeBaseQuotePreview({ ...reply, final_price: "-1" }, "RUB")).toBeNull();
    expect(decodeBaseQuotePreview({ ...reply, final_price: 270 }, "RUB")).toBeNull();
  });
});
