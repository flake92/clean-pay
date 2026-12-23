import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/invite/[code]/route";
import {
  referralAttributionCookieName,
  verifyReferralAttributionValue,
} from "@/backend/integrations/referral/referral-attribution";

describe("canonical referral entry route", () => {
  it("stores signed attribution and sends a guest to registration then tariffs", async () => {
    const response = await GET(
      new Request("https://evil.example/invite/Friend42"),
      { params: Promise.resolve({ code: "Friend42" }) },
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "http://localhost:8080/register?redirect_to=%2Ftariffs",
    );
    const cookie = response.cookies.get(referralAttributionCookieName);
    expect(cookie).toMatchObject({
      httpOnly: true,
      path: "/",
      sameSite: "lax",
      secure: false,
    });
    expect(verifyReferralAttributionValue(cookie?.value)).toBe("Friend42");
  });

  it.each(["ab", "friend_code", "..", " Friend42 ", "a".repeat(65)])(
    "returns 404 without a cookie for invalid code %s",
    async (code) => {
      const response = await GET(
        new Request(`http://localhost:8080/invite/${encodeURIComponent(code)}`),
        { params: Promise.resolve({ code }) },
      );

      expect(response.status).toBe(404);
      expect(response.cookies.get(referralAttributionCookieName)).toBeUndefined();
    },
  );
});

describe("a one-time link of RemnaShop 1.3", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  const open = async (answer: Response | Error) => {
    vi.stubEnv("CLEAN_PAY_REMNASHOP_API", "v1"); vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN", "https://shop.test"); vi.stubEnv("CLEAN_PAY_V1_PROXY_SECRET", "p".repeat(32));
    vi.stubGlobal("fetch", vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; }));
    const response = await GET(new Request("http://localhost:8080/invite/ABCDEF123456"), { params: Promise.resolve({ code: "ABCDEF123456" }) });
    return [response.headers.get("location"), response.cookies.get(referralAttributionCookieName) !== undefined];
  };
  it("tells about a spent one and keeps the invitation in every doubtful case", async () => {
    expect(await open(Response.json({ valid: false }))).toEqual(["http://localhost:8080/login?invite=spent", false]);
    for (const answer of [Response.json({ valid: true }), Response.json({ detail: "Not Found" }, { status: 404 }), new Error("offline")]) {
      expect(await open(answer)).toEqual(["http://localhost:8080/login", true]);
    }
  });
});
