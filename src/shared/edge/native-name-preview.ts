import { z } from "zod";

export const nativeOwnName = z.string().trim().min(1).max(64).regex(/^[^\p{Cc}\p{Cf}]+$/u);

export function nativeNamePreviewEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env.NODE_ENV !== "production" && env.CLEAN_PAY_V1_CABINET_NAME_PREVIEW === "true";
}
