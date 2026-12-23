import { expect, it } from "vitest";

import { connectGuide, paymentPage, safeAppTemplate } from "@/backend/integrations/remnashop/native-cabinet-pages";

it("lets the guide open apps and shop pages, never scripts", () => {
  expect(["happ://add/{{SUBSCRIPTION_LINK}}", "v2raytun://import/x", "javascript://%0aalert(1)", "JavaScript:alert(1)", "data:text/html,x", "/cabinet", "file:///etc"].map(safeAppTemplate))
    .toEqual([true, true, false, false, false, false, false]);
  const label = { ru: "Кнопка" };
  const guide = connectGuide.parse({ platforms: [{ id: "ios", apps: [{ id: "a", name: "A", featured: true, extra: 1, steps: [{ title: label, body: null, icon: "x", buttons: [
    { kind: "external", label, url: "http://plain.test" }, { kind: "external", label, url: "https://ok.test" }, { kind: "deep_link", label, template: "javascript:1", encode: "raw" },
    { kind: "later", label }, { kind: "copy_link", label }] }] }] }] });
  expect(guide.platforms[0].apps[0].steps[0].buttons.map(button => button.kind)).toEqual(["external", "copy_link"]);
  expect(guide.platforms[0].apps[0]).not.toHaveProperty("extra");
});

it("passes only the shown fields of a payment", () => {
  const item = { id: 1, status: "PAID", final_price: "0E-8", currency: "RUB", purchase_type: "NEW", plan_name: "Про", duration_days: 30, created_at: null };
  expect(paymentPage.parse({ items: [{ ...item, gateway_id: "secret" }], total: 1 }).items).toEqual([item]);
});
