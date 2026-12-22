// After the way back: the old shop serves its customers and owns its bot again.
import assert from "node:assert/strict";

const shop = "http://127.0.0.1:5000/api/v1/public";
const headers = {
  "content-type": "application/json", "x-remnashop-auth-service-key": process.env.SERVICE_KEY,
  host: "shop.ci.clean-pay.dev", "x-forwarded-proto": "https",
};
const session = await fetch(`${shop}/auth/service-session`, { method: "POST", headers, body: JSON.stringify({ email: "anna@example.com", user_id: "2" }) });
assert.equal(session.status, 200, await session.clone().text());
const cookie = session.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
const current = await fetch(`${shop}/subscription/current`, { headers: { ...headers, cookie } });
assert.equal(current.status, 200, await current.clone().text());
const subscription = await current.json();
const today = new Date(); today.setUTCHours(0, 0, 0, 0);
assert.equal(Date.parse(subscription.expire_at), today.getTime() + 20 * 86400000);
assert.match(subscription.url, /shortanna$/u);
console.log("ok   the old shop still has the customer's subscription as it was before the move");

const webhook = await (await fetch("http://127.0.0.1:8025/webhook")).json();
assert.match(webhook.url, /^https:\/\/shop\.ci\.clean-pay\.dev\//u);
assert.notEqual(webhook.secret, "new");
console.log("ok   the bot answers to the old shop again");
