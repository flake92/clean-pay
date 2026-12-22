import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeNativePaymentPreview } from "@/app/cabinet/native-payment-preview-view";
import { NativeConnectPreview } from "@/app/cabinet/native-connect-preview";
import {
  decodeConnectionDestination, decodeOwnedConnectionRows, selectableConnection,
} from "@/app/cabinet/native-connect-view";
import { nativeCabinetPreviewEnabled, needsNativeCabinetServerGate } from "@/shared/edge/native-cabinet-preview";

it("keeps the existing cabinet route unless a separate nonproduction flag opts in", () => {
  expect(nativeCabinetPreviewEnabled({})).toBe(false);
  expect(nativeCabinetPreviewEnabled({ NODE_ENV: "production", CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: "true" })).toBe(false);
  expect(nativeCabinetPreviewEnabled({ NODE_ENV: "development", CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: "yes" })).toBe(false);
  expect(nativeCabinetPreviewEnabled({ NODE_ENV: "development", CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: "true" })).toBe(true);
});

const item = { id: 8, status: "ACTIVE", expire_at: "2030-01-01T00:00:00Z" };
it("decodes a bounded owned read without carrying private fields into view-model state", () => {
  expect(decodeOwnedConnectionRows({ items: [{ ...item, url: "not-an-owned-link", connect_signature: "discard" }], total: 1 }))
    .toEqual([{ id: 8, status: "ACTIVE", expireAt: item.expire_at }]);
  expect(decodeOwnedConnectionRows({ items: [], total: 0 })).toEqual([]);
  expect(decodeOwnedConnectionRows({ items: [item, item], total: 2 })).toBeNull();
  expect(decodeOwnedConnectionRows({ items: [item], total: 0 })).toBeNull();
  expect(decodeOwnedConnectionRows({ items: [{ ...item, expire_at: "now" }], total: 1 })).toBeNull();
  expect(decodeOwnedConnectionRows({ items: [{ ...item, status: "NATIVE_INVALID" }], total: 1 })).toBeNull();
  expect(decodeOwnedConnectionRows({ items: [{ ...item, id: -1 }], total: 1 })).toBeNull();
});

it("does not display actionable connect at or after expiry, or for inactive rows", () => {
  const expiry = Date.parse(item.expire_at);
  const row = { id: item.id, status: "ACTIVE" as const, expireAt: item.expire_at };
  expect(selectableConnection(row, expiry - 1)).toBe(true);
  expect(selectableConnection(row, expiry)).toBe(false);
  expect(selectableConnection({ ...row, status: "DISABLED" }, expiry - 1)).toBe(false);
});

it("rejects malformed, unauthorized-type or multi-field destinations in the browser as defense in depth", () => {
  const url = "https://connect.example.test/path";
  expect(decodeConnectionDestination({ url })).toBe(url);
  for (const bad of ["http://connect.example.test/path", "data:text/html,test",
    "https://actor@connect.example.test/path", url + "#x", url + "\tx", url + "\\x"]) {
    expect(decodeConnectionDestination({ url: bad })).toBeNull();
  }
  expect(decodeConnectionDestination({ url, connect_signature:"should-never-arrive" })).toBeNull();
});

it("delegates exact read-only cabinet preview navigation to its native server gate, not to legacy", () => {
  const local = { NODE_ENV: "development", CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: "true" };
  const query = new URLSearchParams("native=connect");
  expect(needsNativeCabinetServerGate(local, "GET", "/cabinet", query)).toBe(true);
  expect(needsNativeCabinetServerGate(local, "HEAD", "/cabinet", query)).toBe(true);
  expect(needsNativeCabinetServerGate(local, "POST", "/cabinet", query)).toBe(false);
  expect(needsNativeCabinetServerGate(local, "GET", "/cabinet/other", query)).toBe(false);
  expect(needsNativeCabinetServerGate(local, "GET", "/cabinet", new URLSearchParams("native=other"))).toBe(false);
  expect(needsNativeCabinetServerGate({ ...local, NODE_ENV: "production" }, "GET", "/cabinet", query)).toBe(false);
  // Ambiguous explicit native navigation must reach a rejecting server gate,
  // not fall through to a previously signed-in legacy account.
  expect(needsNativeCabinetServerGate(local, "GET", "/cabinet", new URLSearchParams("native=connect&native=other"))).toBe(true);
});

it("states that password changes are unavailable in the native-only preview without rendering a credential form", () => {
  const view = renderToStaticMarkup(createElement(NativeConnectPreview));
  expect(view).toContain("Смена пароля в этом кабинете недоступна.");
  expect(view).toContain("Тестовый режим подключения подписки.");
  expect(view).not.toMatch(/type="password"|\/auth\/change-password|\/profile/);
});

it("shows only explicitly enabled native payments in the preview and labels missing legacy history", () => {
  const ordinary = renderToStaticMarkup(createElement(NativeConnectPreview));
  const preview = renderToStaticMarkup(createElement<{showPaymentPreview?: boolean}>(NativeConnectPreview, {showPaymentPreview:true}));
  expect(ordinary).not.toContain("Показать платежи");
  expect(preview).toContain("Показать платежи");
  expect(preview).toContain("Платежи из старой версии здесь не показаны.");
  expect(preview).not.toMatch(/provider_id|payment_url|вернуть деньги|повторить оплату/u);
});

it("accepts only a complete bounded first page and never retains provider or archive identity fields", () => {
  const item = {id: 14, status:"PAID", final_price:"300.00", currency:"RUB", purchase_type:"RENEW", created_at:"2026-01-02T03:04:05Z"};
  const page = {page:1,page_size:20,total:1,items:[{...item, provider_id:"opaque", url:"hidden"}]};
  expect(decodeNativePaymentPreview(page)).toEqual({total:1,rows:[{id:14,status:"Оплачен",amount:"300.00",
    currency:"RUB",purchase:"Продление",date:"2026-01-02"}]});
  expect(decodeNativePaymentPreview({...page,total:0,items:[]})).toEqual({total:0, rows:[]});
  for (const bad of [{...page,total:2},{...page,page:2},{...page,total:2,items:[item,item]},
    {...page,items:[{...item,status:"__proto__"}]},{...page,items:[{...item,final_price:"1+2"}]}])
    expect(decodeNativePaymentPreview(bad)).toBeNull();
});

it("projects bounded limit numbers only on the explicit native entitlement opt-in", () => {
  const limits = {...item,effective_traffic_limit:35,effective_device_limit:4,device_fingerprint:"discard"};
  const input={items:[limits],total:1};
  expect(decodeOwnedConnectionRows(input)).toEqual([{id:8,status:"ACTIVE",expireAt:item.expire_at}]);
  expect(decodeOwnedConnectionRows(input,true)).toEqual([{id:8,status:"ACTIVE",expireAt:item.expire_at,limits:{traffic:35,devices:4}}]);
  for (const bad of [item,{...limits,effective_device_limit:-1},{...limits,effective_traffic_limit:2147483648}])
    expect(decodeOwnedConnectionRows({items:[bad],total:1},true)).toBeNull();
});

it("does not claim that a customer can buy add-ons in the read-only preview", () => {
  const view=renderToStaticMarkup(createElement<{showLimits?: boolean}>(NativeConnectPreview,{showLimits:true}));
  expect(view).toContain("Докупка трафика и устройств в этом режиме недоступна.");
  expect(view).not.toMatch(/checkout|Купить трафик|Купить устройство/u);
});
