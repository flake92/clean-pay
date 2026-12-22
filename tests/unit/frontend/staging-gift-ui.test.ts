/** @vitest-environment jsdom */
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import StagingGiftPage from "@/app/gift/staging/page";
import { fixtureGiftUiConfig } from "@/app/gift/staging/fixture-ui-config";
import { StagingGiftClient } from "@/app/gift/staging/staging-gift-client";
const m=vi.hoisted(()=>({actor:vi.fn(),headers:vi.fn(),fetch:vi.fn()}));
vi.mock("next/headers",()=>({headers:m.headers}));
vi.mock("next/navigation",()=>({notFound:()=>{throw new Error("not found");}}));
vi.mock("@/app/_composition/remnashop-v1-runtime",()=>({nativeSessionEnabled:()=>true,getEnv:()=>({publicAppUrl:"https://fixture.invalid"})}));
vi.mock("@/app/auth/v1/session/gifts/verified-actor",()=>({resolveVerifiedNativeGiftActor:m.actor}));
const selection={operationId:"00000000-0000-4000-8000-000000000001",quoteHash:"a".repeat(64)};
const configured={
  NODE_ENV:"test",CLEAN_PAY_V1_GIFT_FIXTURE_UI:"true",CLEAN_PAY_V1_GIFT_FIXTURE_CHECKOUT:"true",
  CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL:"true",CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM:"true",CLEAN_PAY_V1_GIFT_FIXTURE_UI_BUYER_ID:"3",
  CLEAN_PAY_V1_GIFT_FIXTURE_UI_OPERATION_ID:selection.operationId,CLEAN_PAY_V1_GIFT_FIXTURE_UI_QUOTE_HASH:selection.quoteHash,
};
const code="FIXTURE-ONLY-CODE";
beforeEach(()=>{
  vi.resetAllMocks();vi.stubGlobal("fetch",m.fetch);
  for(const [k,v] of Object.entries(configured))vi.stubEnv(k,v);
  m.headers.mockResolvedValue(new Headers({cookie:"native=fixture"}));
});
afterEach(()=>{cleanup();vi.unstubAllEnvs();vi.unstubAllGlobals();});
it("fails closed in production, by default or with invalid configuration before loading identity",async()=>{
  expect(fixtureGiftUiConfig({...configured,CLEAN_PAY_V1_GIFT_FIXTURE_UI_BUYER_ID:"-3"})).toBeNull();
  expect(fixtureGiftUiConfig({...configured,CLEAN_PAY_V1_GIFT_FIXTURE_UI_QUOTE_HASH:"bad"})).toBeNull();
  expect(fixtureGiftUiConfig({...configured,CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM:""})).toBeNull();
  vi.stubEnv("NODE_ENV","production");
  await expect(StagingGiftPage()).rejects.toThrow("not found");
  expect(m.actor).not.toHaveBeenCalled();
});
it("requires a verified current actor, and never shows the buyer controls to the recipient",async()=>{
  m.actor.mockResolvedValueOnce({ok:false,status:401}).mockResolvedValueOnce({ok:true,accountId:3,stillCurrent:async()=>false})
    .mockResolvedValueOnce({ok:true,accountId:4,stillCurrent:async()=>true});
  await expect(StagingGiftPage()).rejects.toThrow("not found");
  await expect(StagingGiftPage()).rejects.toThrow("not found");
  render(await StagingGiftPage());
  expect(screen.queryByRole("button",{name:"Создать тестовый счёт"})).toBeNull();
  expect(screen.getByRole("button",{name:"Погасить тестовый подарок"})).toBeTruthy();
});
it("makes only the same-origin fixture checkout and explicit noncached reveal available",async()=>{
  m.actor.mockResolvedValueOnce({ok:true,accountId:3,stillCurrent:async()=>true});
  render(await StagingGiftPage());
  m.fetch.mockResolvedValueOnce(Response.json({simulated:true,invoiceRef:"fixture-"+selection.operationId},{status:202}))
    .mockResolvedValueOnce(Response.json({simulated:true,code}));
  fireEvent.click(screen.getByRole("button",{name:"Создать тестовый счёт"}));
  await screen.findByText(/Тестовый счёт создан/);
  fireEvent.click(screen.getByRole("button",{name:"Показать тестовый код"}));
  expect(await screen.findByText(code)).toBeTruthy();
  expect(m.fetch).toHaveBeenNthCalledWith(1,"/auth/v1/session/gifts/staging-checkout",expect.objectContaining({cache:"no-store",redirect:"error",credentials:"same-origin",body:JSON.stringify(selection)}));
  expect(m.fetch).toHaveBeenNthCalledWith(2,"/auth/v1/session/gifts/staging-reveal",expect.objectContaining({body:JSON.stringify({operationId:selection.operationId})}));
  fireEvent.click(screen.getByRole("button",{name:"Скрыть код"}));
  expect(screen.queryByText(code)).toBeNull();
});
it("retries an uncertain redemption with the same operation and clears the code on confirmation",async()=>{
  render(createElement(StagingGiftClient,{checkout:null}));
  m.fetch.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(Response.json({simulated:true,recorded:true}));
  const field=screen.getByLabelText("Код тестового подарка") as HTMLInputElement;
  fireEvent.change(field,{target:{value:code}});
  fireEvent.click(screen.getByRole("button",{name:"Погасить тестовый подарок"}));
  await screen.findByText(/Нет подтверждения/);
  fireEvent.click(screen.getByRole("button",{name:"Погасить тестовый подарок"}));
  await screen.findByText("Тестовый подарок погашен.");
  const [first,second]=m.fetch.mock.calls;
  expect(first[0]).toBe("/auth/v1/session/gifts/staging-redeem");
  expect(second[1].body).toBe(first[1].body);
  expect(JSON.parse(first[1].body)).toEqual({operationId:expect.any(String),code});
  await waitFor(()=>expect(field.value).toBe(""));
});
