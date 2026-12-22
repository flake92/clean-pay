// A customer's path through CleanPay after the move, checked against the panel.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { panel } from "./panel.mjs";

const token = process.env.PANEL_TOKEN;
const day = 86400000;
const step = (name) => console.log(`ok   ${name}`);
const edge = async (path) => (await fetch(`http://127.0.0.1:8025${path}`)).json();
const panelUser = (shortUuid) => panel(token, `/users/by-short-uuid/${shortUuid}`);
const until = async (name, check, seconds = 40) => {
  for (let left = seconds; ; left -= 1) {
    const value = await check();
    if (value) return value;
    assert.ok(left > 0, `timed out: ${name}`);
    await sleep(1000);
  }
};

async function customer(email) {
  const jar = new Map();
  const call = async (path, body, method = "POST") => {
    const response = await fetch(`http://127.0.0.1:4000${path}`, {
      method, redirect: "manual", body: body && JSON.stringify(body),
      headers: {
        origin: "https://pay.ci.clean-pay.dev", "x-forwarded-proto": "https", "x-forwarded-host": "pay.ci.clean-pay.dev",
        "x-forwarded-for": "203.0.113.7", cookie: [...jar].map((pair) => pair.join("=")).join("; "),
        ...(body && { "content-type": "application/json" }),
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/u.exec(line);
      if (value) jar.set(name, value); else jar.delete(name);
    }
    const text = await response.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* not every answer has a body */ }
    return { status: response.status, data };
  };
  const ask = async (path, body, status = 200) => {
    const answer = await call(path, body);
    assert.equal(answer.status, status, `${path}: ${answer.status} ${JSON.stringify(answer.data).slice(0, 300)}`);
    return answer.data;
  };
  await ask("/auth/v1/email/request-code", { email }, 204);
  const code = await until(`mail to ${email}`, async () => (await edge(`/mail?to=${email}`)).at(-1)?.code);
  await ask("/auth/v1/email/verify", { code }, 204);
  const overview = () => ask("/auth/v1/session/overview", {});
  const buy = async (selection) => {
    const quote = await ask("/auth/v1/session/checkout/quote", selection);
    const order = await ask("/auth/v1/session/checkout", { operation_id: crypto.randomUUID(), selection, expected_price: quote.final_price, customer_email: null }, 201);
    const paid = await edge(`/pay?id=${new URL(order.payment_url).searchParams.get("orderId")}`);
    assert.equal(paid.webhook, 200);
    await until("payment", async () => (await ask("/auth/v1/session/transactions/status", { transaction_id: order.order_id })).status === "PAID");
    return quote.final_price;
  };
  return { ask, overview, buy };
}
// RemnaShop 1.2 reads a 30 day plan as a calendar month, up to the last day of a shorter one.
const monthAfter = (text) => {
  const date = new Date(text), wanted = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + 1);
  if (date.getUTCDate() !== wanted) date.setUTCDate(0);
  return date.getTime();
};
const selection = (rest) => ({ plan_id: 1, duration_days: 30, currency: "RUB", gateway_type: "YOOKASSA", payment_method: null, ...rest });
const link = async (who, id) => (await who.ask(`/auth/v1/session/subscriptions/connect?subscription_id=${id}`)).url;

// Each customer is independent: one failure still shows how the others fare.
const failures = [];
const part = (name, run) => run().catch((error) => { failures.push(name); console.log(`FAIL ${name}:`, error); });

await part("anna", async () => {
  const anna = await customer("anna@example.com");
  const [subscription] = (await anna.overview()).subscriptions;
  const before = await panelUser("shortanna");
  assert.equal(Date.parse(subscription.expire_at), Date.parse(before.expireAt));
  step("a moved customer signs in by e-mail and sees the panel's term");

  assert.equal(await link(anna, subscription.id), before.subscriptionUrl);
  step("the connection link is the panel's own, unchanged by the move");

  await panel(token, "/hwid/devices", { hwid: "rehearsal-device-1", userId: before.id, platform: "iOS", deviceModel: "iPhone" });
  const devices = await anna.ask(`/auth/v1/session/subscriptions/devices?subscription_id=${subscription.id}`);
  assert.deepEqual([devices.total, devices.items[0].platform], [1, "iOS"]);
  step("the cabinet lists the device known to the panel");

  assert.equal(Number(await anna.buy(selection({ purchase_type: "RENEW", subscription_id: subscription.id }))), 270);
  const renewed = await until("renewal in the panel", async () => {
    const user = await panelUser("shortanna");
    return Date.parse(user.expireAt) > Date.parse(before.expireAt) && user;
  });
  assert.equal(Date.parse(renewed.expireAt), monthAfter(before.expireAt));
  assert.equal(renewed.id, before.id);
  step("a paid renewal keeps her 10% discount and adds one calendar month in the panel");

  await anna.ask("/auth/v1/session/subscriptions/reissue", { subscription_id: subscription.id }, 204);
  const fresh = await until("new link", async () => {
    const url = await link(anna, subscription.id);
    return url !== before.subscriptionUrl && url;
  });
  assert.equal((await panelUser(new URL(fresh).pathname.split("/").at(-1))).id, before.id);
  await assert.rejects(panelUser("shortanna"), { status: 404 });
  step("a reissued link works and the old one is closed");
});

await part("boris", async () => {
  const boris = await customer("boris@example.com");
  const [old] = (await boris.overview()).subscriptions;
  const limits = await panelUser("shortboris");
  await boris.buy(selection({ purchase_type: "CHANGE", subscription_id: old.id }));
  const changed = await until("plan change in the panel", async () => {
    const user = await panelUser("shortboris");
    return user.trafficLimitBytes === 100 * 1024 ** 3 && user;
  });
  assert.deepEqual([limits.trafficLimitBytes, changed.id, changed.hwidDeviceLimit], [0, limits.id, 3]);
  step("a paid plan change applies the new limits to the same panel user");
});

await part("gleb", async () => {
  const gleb = await customer("gleb@example.com");
  assert.equal((await gleb.overview()).subscriptions.length, 0);
  await gleb.ask("/auth/v1/session/promocode", { code: "GIFT-AAAA-BBBB-CCCC", subscription_id: null }, 204);
  const [gift] = await until("gift", async () => {
    const { subscriptions } = await gleb.overview();
    return subscriptions.length === 1 && subscriptions;
  });
  const term = (Date.parse(gift.expire_at) - Date.now()) / day;
  assert.ok(term > 364 && term < 366, `gift term ${term}`);
  const giftUser = await panelUser(new URL(await link(gleb, gift.id)).pathname.split("/").at(-1));
  assert.equal(Date.parse(giftUser.expireAt), Date.parse(gift.expire_at));
  step("a gift bought in the old shop opens a year for its receiver");
});

await part("newcomer", async () => {
  const newcomer = await customer("new@gmail.com");
  await newcomer.buy(selection({ purchase_type: "NEW", subscription_id: null }));
  const [bought] = await until("first purchase", async () => {
    const { subscriptions } = await newcomer.overview();
    return subscriptions.length === 1 && subscriptions;
  });
  assert.equal((await panelUser(new URL(await link(newcomer, bought.id)).pathname.split("/").at(-1))).status, "ACTIVE");
  step("a new customer registers, pays and gets an active panel user");
});

if (failures.length) process.exit(1);
console.log("ALL OK");
