import { createHash } from "node:crypto";
import { z } from "zod";

export const telegramLoginCookie = "__Host-cleanpay-v1-telegram-login";
export const telegramLoginTicket = z.object({ token: z.string(), binding: z.string() });
export const telegramLoginKey = (proof: string) =>
  "clean-pay:v1:telegram-login:" + createHash("sha256").update(proof).digest("hex");

export function readTelegramLoginProof(request: Request) {
  const values = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(telegramLoginCookie + "="));
  const value = values[0]?.slice(telegramLoginCookie.length + 1);
  return values.length === 1 && value && /^[a-f0-9]{64}$/u.test(value) ? value : null;
}
