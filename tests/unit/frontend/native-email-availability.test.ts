import { describe, expect, it } from "vitest";
import { decodeNativeEmailAvailability, prepareNativeEmailCodeRequest } from "@/app/auth/v1/email/native-email-availability";

describe("native email availability", () => {
  it("accepts explicitly enabled OTP and a supported public challenge", () => {
    expect(decodeNativeEmailAvailability({ email: true, captcha: null })).toEqual({ kind: "available" });
    expect(decodeNativeEmailAvailability({
      email: true, captcha: { provider: "TURNSTILE", site_key: "test_site-key" },
    })).toEqual({ kind: "available", turnstileSiteKey: "test_site-key" });
    expect(decodeNativeEmailAvailability({ email: false, captcha: null })).toEqual({ kind: "disabled" });
  });

  it("does not mistake an unavailable or different challenge for no challenge", () => {
    expect(decodeNativeEmailAvailability({ email: true })).toEqual({ kind: "unavailable" });
    expect(decodeNativeEmailAvailability({
      email: true, captcha: { provider: "HCAPTCHA", site_key: "configured" },
    })).toEqual({ kind: "unsupported-challenge" });
    expect(decodeNativeEmailAvailability({
      email: true, captcha: { provider: "TURNSTILE", site_key: "https://example.test/script" },
    })).toEqual({ kind: "unavailable" });
  });

  it("only sends OTP when a required challenge token is present", () => {
    expect(prepareNativeEmailCodeRequest(" owner@example.com ", false, "unused")).toEqual({ email: "owner@example.com" });
    expect(prepareNativeEmailCodeRequest("owner@example.com", true, null)).toBeNull();
    expect(prepareNativeEmailCodeRequest("owner@example.com", true, "human-token")).toEqual({
      email: "owner@example.com", captchaToken: "human-token",
    });
    expect(prepareNativeEmailCodeRequest("owner@example.com", true, "x".repeat(4097))).toBeNull();
  });
});
