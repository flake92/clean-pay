export function fixtureGiftUiConfig(env: Readonly<Record<string, string | undefined>>) {
  if (env.NODE_ENV === "production" || env.CLEAN_PAY_V1_GIFT_FIXTURE_UI !== "true"
    || env.CLEAN_PAY_V1_GIFT_FIXTURE_CHECKOUT !== "true" || env.CLEAN_PAY_V1_GIFT_FIXTURE_REVEAL !== "true"
    || env.CLEAN_PAY_V1_GIFT_FIXTURE_REDEEM !== "true") return null;
  const buyer = env.CLEAN_PAY_V1_GIFT_FIXTURE_UI_BUYER_ID ?? "";
  const buyerId = Number(buyer);
  const operationId = env.CLEAN_PAY_V1_GIFT_FIXTURE_UI_OPERATION_ID ?? "";
  const quoteHash = env.CLEAN_PAY_V1_GIFT_FIXTURE_UI_QUOTE_HASH ?? "";
  if (!/^[1-9][0-9]{0,9}$/u.test(buyer) || buyerId>2147483647
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(operationId)
    || !/^[a-f0-9]{64}$/u.test(quoteHash)) return null;
  return { buyerId, checkout:{operationId,quoteHash} };
}
