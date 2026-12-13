import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NativeConnectPreview } from "@/app/cabinet/native-connect-preview";
import { decodeNativeReferralPreview, nativeReferralPreviewEnabled } from "@/app/cabinet/native-referral-preview-view";

const fixture = { referralCode: "fixture-alice", pointsBalance: "000012345678.123456", bonusDays: 25,
  countsByLevel: { "3": 1, "1": 2 }, referrer: "private@example.test", rewards: [{ buyer: "hidden" }] };

it("gates the referral display in production and until both nonproduction flags are enabled", () => {
  const env = { NODE_ENV: "development", CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: "true", CLEAN_PAY_V1_REFERRAL_SUMMARY: "true" };
  expect(nativeReferralPreviewEnabled({})).toBe(false);
  expect(nativeReferralPreviewEnabled({...env, CLEAN_PAY_V1_REFERRAL_SUMMARY: "yes"})).toBe(false);
  expect(nativeReferralPreviewEnabled({...env, CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: undefined})).toBe(false);
  expect(nativeReferralPreviewEnabled({...env, NODE_ENV: "production"})).toBe(false);
  expect(nativeReferralPreviewEnabled(env)).toBe(true);
});

it("renders one opt-in read button but no referral identity in the server markup", () => {
  const html = renderToStaticMarkup(createElement<{showReferralSummary?: boolean}>(NativeConnectPreview, {showReferralSummary:true}));
  expect(renderToStaticMarkup(createElement(NativeConnectPreview))).not.toContain("Реферальная сводка RemnaShop");
  expect(html).toContain("Показать реферальную сводку");
  expect(html).not.toContain("fixture-alice");
  expect(html).not.toContain("private@example.test");
});

it("projects bounded fields, ignores purchaser IDs and retains exact digits", () => {
  expect(decodeNativeReferralPreview(fixture)).toEqual({referralCode:"fixture-alice",pointsBalance:"000012345678.123456",
    bonusDays:25,countsByLevel:[{level:1,count:2},{level:3,count:1}]});
  expect(decodeNativeReferralPreview({...fixture,referralCode:null,countsByLevel:{}})).toEqual(
    {referralCode:null,pointsBalance:"000012345678.123456",bonusDays:25,countsByLevel:[]});
});

it("rejects malformed or out-of-scope display payloads", () => {
  for (const bad of [null, [], {...fixture,referralCode:"https://x.test"}, {...fixture,referralCode:undefined},
    {...fixture,pointsBalance:0},{...fixture,pointsBalance:"1e6"},{...fixture,bonusDays:-1},
    {...fixture,bonusDays:2147483648},{...fixture,countsByLevel:{"4":1}},{...fixture,countsByLevel:{"1":1.5}},
    {...fixture,countsByLevel:JSON.parse('{"__proto__":2}')}]) {
    expect(decodeNativeReferralPreview(bad)).toBeNull();
  }
});
