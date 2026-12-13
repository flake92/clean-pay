import { describe, expect, it } from "vitest";
import { nativeEmailPreviewEnabled } from "@/app/auth/v1/email/preview-enabled";

const gates = {
  CLEAN_PAY_V1_EMAIL_UI_PREVIEW: "true",
  CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: "true",
  CLEAN_PAY_V1_REQUEST_CODE: "true",
  CLEAN_PAY_V1_NATIVE_SESSION: "true",
  CLEAN_PAY_V1_SUBSCRIPTION_LIST: "true",
  CLEAN_PAY_V1_SUBSCRIPTION_CONNECT: "true",
};

describe("opt-in native email preview", () => {
  it("only opens a complete nonproduction preview", () => {
    expect(nativeEmailPreviewEnabled({ ...gates, NODE_ENV: "development" })).toBe(true);
    expect(nativeEmailPreviewEnabled({ NODE_ENV: "development" })).toBe(false);
  });

  it.each(Object.keys(gates))("requires %s", (key) => {
    expect(nativeEmailPreviewEnabled({ ...gates, [key]: undefined, NODE_ENV: "development" })).toBe(false);
  });

  it("never exposes a parallel path when production or Turnstile is enabled", () => {
    expect(nativeEmailPreviewEnabled({ ...gates, NODE_ENV: "production" })).toBe(false);
    expect(nativeEmailPreviewEnabled({ ...gates, NODE_ENV: "development", TURNSTILE_ENABLED: "true" })).toBe(false);
  });
});
