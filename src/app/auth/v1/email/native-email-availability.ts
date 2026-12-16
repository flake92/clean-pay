import { z } from "zod";

export type NativeEmailAvailability =
  | { kind: "available"; turnstileSiteKey?: string }
  | { kind: "disabled" | "unsupported-challenge" | "unavailable" };

const methodsSchema = z.object({
  email: z.boolean(),
  captcha: z.union([
    z.null(),
    z.object({
      provider: z.string().min(1).max(64),
      site_key: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u),
    }),
  ]),
});

export function decodeNativeEmailAvailability(value: unknown): NativeEmailAvailability {
  const result = methodsSchema.safeParse(value);
  if (!result.success) return { kind: "unavailable" };
  if (!result.data.email) return { kind: "disabled" };
  const challenge = result.data.captcha;
  if (!challenge) return { kind: "available" };
  if (challenge.provider !== "TURNSTILE") return { kind: "unsupported-challenge" };
  return { kind: "available", turnstileSiteKey: challenge.site_key };
}

export function prepareNativeEmailCodeRequest(email: string, requiresChallenge: boolean, captchaToken: string | null) {
  const address = email.trim();
  if (!address) return null;
  if (!requiresChallenge) return { email: address };
  if (!captchaToken || captchaToken.length > 4096) return null;
  return { email: address, captchaToken };
}
