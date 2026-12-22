// Everything of the outside world the rehearsal needs, on one private address:
// HTTPS in front of RemnaShop and CleanPay, a YooKassa stand-in and a mailbox. The shop and
// CleanPay run unmodified and find these under the real host names.
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const payments = new Map();
const mails = [];
const json = (response, status, value) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
};
const read = async (request) => {
  const parts = [];
  for await (const part of request) parts.push(part);
  return Buffer.concat(parts).toString();
};

async function yookassa(request, response) {
  if (request.method === "GET") {
    const found = payments.get(request.url.split("/").at(-1));
    return json(response, found ? 200 : 404, found ?? {});
  }
  const order = JSON.parse(await read(request));
  const id = crypto.randomUUID();
  payments.set(id, {
    id, status: "pending", paid: false, amount: order.amount, metadata: order.metadata ?? {},
    recipient: { account_id: "100", gateway_id: "1" }, created_at: new Date().toISOString(),
    test: false, refundable: false,
    confirmation: { type: "redirect", return_url: order.confirmation.return_url, confirmation_url: `https://yoomoney.ru/checkout/payments/v2/contract?orderId=${id}` },
  });
  json(response, 200, payments.get(id));
}

function proxy(request, response) {
  const [host, port] = request.headers.host === "pay.ci.clean-pay.dev" ? ["clean-pay", 4000] : ["remnashop", 5000];
  const headers = { ...request.headers, "x-forwarded-for": request.socket.remoteAddress, "x-forwarded-proto": "https", "x-forwarded-host": request.headers.host };
  const upstream = http.request(
    { host, port, path: request.url, method: request.method, headers },
    (answer) => { response.writeHead(answer.statusCode, answer.headers); answer.pipe(response); },
  );
  upstream.on("error", () => { response.writeHead(502); response.end(); });
  request.pipe(upstream);
}

https.createServer({ key: readFileSync("/edge/tls.key"), cert: readFileSync("/edge/tls.crt") }, (request, response) =>
  (request.headers.host === "api.yookassa.ru" ? yookassa : proxy)(request, response)).listen(443);

// The rehearsal's own handle: read a mail, pay an order.
http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://edge");
  if (url.pathname === "/mail") return json(response, 200, mails.filter((mail) => mail.to === url.searchParams.get("to")));
  const payment = payments.get(url.searchParams.get("id"));
  if (url.pathname !== "/pay" || !payment) return json(response, 404, {});
  Object.assign(payment, { status: "succeeded", paid: true });
  const answer = await fetch("http://remnashop:5000/api/v1/payments/yookassa", {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "77.75.156.11" },
    body: JSON.stringify({ type: "notification", event: "payment.succeeded", object: payment }),
  });
  json(response, 200, { webhook: answer.status });
}).listen(8080);

net.createServer((socket) => {
  let buffer = "", to = "", data = false;
  const say = (line) => socket.write(`${line}\r\n`);
  say("220 edge ESMTP");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      if (data) {
        const end = buffer.indexOf("\r\n.\r\n");
        if (end < 0) return;
        const text = buffer.slice(0, end).split(/base64\r\n(?:[^\r\n]+\r\n)*\r\n/u)
          .map((part, index) => index ? Buffer.from(part.split("\r\n--")[0], "base64").toString() : part).join("\n");
        mails.push({ to, code: text.match(/(?<![\d#=])\d{6}(?!\d)/u)?.[0] ?? null });
        buffer = buffer.slice(end + 5); data = false; say("250 ok");
        continue;
      }
      const end = buffer.indexOf("\r\n");
      if (end < 0) return;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      const verb = line.slice(0, 4).toUpperCase();
      if (verb === "RCPT") to = line.match(/<([^>]+)>/u)?.[1] ?? "";
      if (verb === "DATA") { data = true; say("354 go"); }
      else if (verb === "QUIT") { say("221 bye"); socket.end(); return; }
      else say("250 ok");
    }
  });
}).listen(2525);
