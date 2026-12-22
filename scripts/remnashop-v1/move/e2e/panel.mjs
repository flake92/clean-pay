// The rehearsal's view of the real Remnawave panel, and its first set-up.
const base = "http://127.0.0.1:3000/api";
export async function panel(token, path, body, method = body ? "POST" : "GET") {
  const response = await fetch(base + path, {
    method, body: body && JSON.stringify(body),
    headers: {
      "x-forwarded-proto": "https", "x-forwarded-for": "127.0.0.1", "x-remnawave-client-type": "browser",
      ...(body && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }),
    },
  });
  const text = await response.text();
  if (!response.ok) throw Object.assign(new Error(`panel ${method} ${path}: ${response.status} ${text.slice(0, 300)}`), { status: response.status });
  return JSON.parse(text).response;
}

if (process.argv[2] === "setup") {
  const password = `Aa1${crypto.randomUUID()}`;
  const { accessToken } = await panel(null, "/auth/register", { username: "rehearsal", password });
  const { token } = await panel(accessToken, "/tokens", { name: "rehearsal", expiresInDays: 2, scopes: ["*"] });
  const day = new Date(); day.setUTCHours(0, 0, 0, 0);
  const until = (days) => new Date(day.getTime() + days * 86400000).toISOString();
  // The same two customers as in fixture-0064.sql, as the old shop left them.
  await panel(token, "/users", { uuid: "00000000-0000-4000-8000-0000000000a1", username: "rs_2000", shortUuid: "shortanna", telegramId: 2000, expireAt: until(20), trafficLimitBytes: 100 * 1024 ** 3, trafficLimitStrategy: "MONTH", hwidDeviceLimit: 3 });
  await panel(token, "/users", { uuid: "00000000-0000-4000-8000-0000000000a2", username: "rs_web_3", shortUuid: "shortboris", expireAt: until(9), trafficLimitBytes: 0 });
  process.stdout.write(token);
}
