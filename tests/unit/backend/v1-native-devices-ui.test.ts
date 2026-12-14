import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { decodeNativeDevices } from "@/app/cabinet/native-device-view";

const row = { name: null, device_model: "Fixture", platform: "Windows", os_version: "11", app: "Happ 2.1.0", hwid: "never in view" };
it("decodes a bounded device list, exposes only the displayed labels", () => {
  expect(decodeNativeDevices({total:1,items:[row]})).toEqual([{label:"Fixture",detail:"Windows 11 · Happ 2.1.0"}]);
  expect(decodeNativeDevices({total:0,items:[]})).toEqual([]);
  expect(decodeNativeDevices({total:1,items:[{...row,name:"Мой ноутбук"}]})?.[0]?.label).toBe("Мой ноутбук");
});
it("fails closed for malformed counts, nonstrings and control characters", () => {
  for (const bad of [{total:2,items:[row]}, {total:101,items:Array(101).fill(row)},
    {total:1,items:[{...row,app:{}}]}, {total:1,items:[{...row,name:"a\u202eb"}]},
    {total:1,items:[{...row,name:"a".repeat(129)}]}]) expect(decodeNativeDevices(bad)).toBeNull();
});
it("keeps the UI opt-in and does not fall back to another account's device endpoint", () => {
  const page=readFileSync("src/app/cabinet/page.tsx","utf8");
  const browser=readFileSync("src/app/cabinet/native-connect-preview.tsx","utf8");
  expect(page).toContain('showDevices={process.env.NODE_ENV !== "production" && process.env.CLEAN_PAY_V1_SUBSCRIPTION_DEVICES === "true"}');
  expect(browser).toContain('listPath + "/devices?subscription_id=" + row.id');
  expect(browser).toContain('!rows?.includes(row)');
  expect(browser).not.toContain("hwid");
});
