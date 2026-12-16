import { describe, expect, it } from "vitest";
import {
  isolatedReleaseCabinetEnabled,
  nativeCabinetPreviewEnabled,
  nativeEmailCodeEnabled,
  needsNativeCabinetServerGate,
  needsReleaseCabinetCheckoutGate,
} from "@/shared/edge/native-cabinet-preview";

const fixture = {
  NODE_ENV: "production",
  CLEAN_PAY_V1_ISOLATED_RELEASE_CABINET: "true",
  APP_URL: "https://pay.ci.clean-pay.dev",
  NEXT_PUBLIC_APP_URL: "https://pay.ci.clean-pay.dev",
  CLEAN_PAY_V1_API_ORIGIN: "https://remnashop-cabinet.test:8443",
  CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: "true",
  CLEAN_PAY_V1_REQUEST_CODE: "true",
};

describe("isolated release cabinet", () => {
  it("only enters the fixture with the exact two origins and explicit switch", () => {
    expect(isolatedReleaseCabinetEnabled(fixture)).toBe(true);
    for (const conflicting of [
      { CLEAN_PAY_V1_ISOLATED_RELEASE_CABINET: undefined },
      { APP_URL: "https://pay.clean-pay.dev" },
      { NEXT_PUBLIC_APP_URL: "https://pay.clean-pay.dev" },
      { CLEAN_PAY_V1_API_ORIGIN: "https://remnashop-cabinet.test.other.test" },
      { CLEAN_PAY_V1_API_ORIGIN: "https://remnashop-cabinet.test/path" },
      { CLEAN_PAY_V1_API_ORIGIN: "http://remnashop-cabinet.test" },
    ]) {
      const env = { ...fixture, ...conflicting };
      expect(isolatedReleaseCabinetEnabled(env)).toBe(false);
      expect(nativeCabinetPreviewEnabled(env)).toBe(false);
      expect(nativeEmailCodeEnabled(env)).toBe(false);
    }
  });

  it("does not grant legacy access or silently enable email and cabinet flags", () => {
    expect(nativeEmailCodeEnabled({ ...fixture, CLEAN_PAY_V1_REQUEST_CODE: undefined })).toBe(false);
    expect(nativeCabinetPreviewEnabled({ ...fixture, CLEAN_PAY_V1_CABINET_CONNECT_PREVIEW: undefined })).toBe(false);
    expect(needsNativeCabinetServerGate(fixture, "GET", "/cabinet", new URLSearchParams("native=connect"))).toBe(true);
    expect(needsNativeCabinetServerGate(fixture, "POST", "/cabinet", new URLSearchParams("native=connect"))).toBe(false);
    expect(needsNativeCabinetServerGate(fixture, "GET", "/cabinet", new URLSearchParams())).toBe(false);
  });
});

describe("isolated release checkout dispatch to server gate", () => {
  it("only allows the exact isolated POST and never opens ordinary cabinet paths", () => {
    const path = "/cabinet/checkout/rehearsal";
    const env = { ...fixture, CLEAN_PAY_V1_ISOLATED_RELEASE_CHECKOUT: "true" };
    expect(needsReleaseCabinetCheckoutGate(env, "POST", path)).toBe(true);
    expect(needsReleaseCabinetCheckoutGate(fixture, "POST", path)).toBe(false);
    expect(needsReleaseCabinetCheckoutGate(env, "GET", path)).toBe(false);
    expect(needsReleaseCabinetCheckoutGate(env, "POST", path + "/elsewhere")).toBe(false);
    expect(needsReleaseCabinetCheckoutGate({ ...env, APP_URL: "https://pay.clean-pay.dev" }, "POST", path)).toBe(false);
  });
});
