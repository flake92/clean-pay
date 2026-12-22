import { describe, expect, it } from "vitest";
import { decodeLegacyPaymentPreview } from "@/app/cabinet/native-legacy-payment-view";
const row={source:"legacy",status:"REFUNDED",kind:"RENEW",currency:"USD",amount:"1.25",createdAt:"2026-01-02T10:00:00.000000Z"};
const payload={status:"read-only",complete:true,items:[row]};
describe("isolated archive cabinet response",()=>{
  it("preserves display-only data",()=>expect(decodeLegacyPaymentPreview(payload)).toEqual({complete:true,items:[row]}));
  it("does not turn denied or malformed data into an empty archive",()=>{
    for(const input of [null,{}, {status:"unavailable"}, {...payload,complete:false}, {...payload,items:Array(21).fill(row)}]){
      expect(decodeLegacyPaymentPreview(input)).toBeNull();
    }
    expect(decodeLegacyPaymentPreview({...payload,items:[]})).toEqual({complete:true,items:[]});
    expect(decodeLegacyPaymentPreview({...payload,complete:false,items:Array(20).fill(row)})?.complete).toBe(false);
  });
  it("rejects ids, credentials, wrong source, status, amount, dates and currencies",()=>{
    for(const patch of [{id:1},{ownerId:3},{token:"sensitive"},{source:"native"},{kind:"OTHER"},{status:"BAD"},{currency:"EUR"},{amount:"0.1"},{createdAt:"yesterday"}]){
      expect(decodeLegacyPaymentPreview({...payload,items:[{...row,...patch}]})).toBeNull();
    }
  });
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NativeConnectPreview } from "@/app/cabinet/native-connect-preview";

it("keeps the archive and payment history independent and default off", () => {
  const ordinary=renderToStaticMarkup(createElement<{showPaymentPreview?: boolean}>(NativeConnectPreview,{showPaymentPreview:true}));
  expect(ordinary).not.toContain("Показать архив");
  const preview=renderToStaticMarkup(createElement<{showLegacyArchive?: boolean}>(NativeConnectPreview,{showLegacyArchive:true}));
  expect(preview).toContain("Платежи до миграции");
  expect(preview).toContain("Показать архив");
  expect(preview).not.toContain("В архиве нет платежей");
  expect(preview).not.toContain("Показать платежи");
});
