import { beforeEach, expect, it, vi } from "vitest";

import { changeNative, loadNativeOverview } from "@/backend/integrations/remnashop/native-cabinet";
import type { NativeSend } from "@/backend/integrations/remnashop/native-checkout";

const send = vi.fn<NativeSend>();
const answers: Record<string, () => Response> = {};
const subscription = { id: 1, status: "ACTIVE", is_trial: false, is_unlimited: false, expire_at: "2027-01-11T00:00:00Z", grace_until: null,
  effective_traffic_limit: 100, effective_device_limit: 3, used_traffic: null, plan_name: "Про", plan_id: 1,
  paused_by_channel_leave: false, url: "https://sub.test/secret", connect_signature: "secret" };

beforeEach(() => {
  Object.assign(answers, {
    "/api/v1/users/me": () => Response.json({ id: 2, email: "a@example.test", name: "Анна", telegram_id: 7 }),
    "/api/v1/subscriptions/me": () => Response.json({ items: [subscription, { ...subscription, id: 2, status: "DELETED" }] }),
    "/api/v1/transactions/me?page=1&page_size=20": () => Response.json({ items: [] }),
    "/api/v1/referrals/me": () => Response.json({ referral_code: "ann002", points: "15", bonus_days: 0 }),
    "/api/v1/subscriptions/me/trial": () => Response.json({ is_available: true, is_free: false }),
  });
  send.mockReset().mockImplementation(async path => answers[path]());
});

it("shows what the customer owns and never the raw link", async () => {
  const result = await loadNativeOverview(send);
  expect(result).toMatchObject({ kind: "ready", overview: { profile: { id: 2 }, subscriptions: [{ id: 1 }], orders: [],
    referral: { referral_code: "ann002" }, trial: null } });
  expect(JSON.stringify(result)).not.toContain("secret");
  expect(JSON.stringify(result)).not.toContain('"id":2,"status"');
});

it("survives the loss of secondary sections but not of the subscriptions", async () => {
  answers["/api/v1/referrals/me"] = () => new Response(null, { status: 500 });
  answers["/api/v1/transactions/me?page=1&page_size=20"] = () => { throw new Error("timeout"); };
  expect(await loadNativeOverview(send)).toMatchObject({ kind: "ready", overview: { orders: null, referral: null } });
  answers["/api/v1/subscriptions/me"] = () => new Response(null, { status: 500 });
  expect(await loadNativeOverview(send)).toEqual({ kind: "unavailable" });
  answers["/api/v1/subscriptions/me"] = () => new Response(null, { status: 401 });
  expect(await loadNativeOverview(send)).toEqual({ kind: "session_ended" });
});

it("reports the shop's own reason for a refused change", async () => {
  send.mockResolvedValueOnce(Response.json({ code: "PROMOCODE_EXPIRED", detail: "x" }, { status: 400 }));
  expect(await changeNative(send, "POST", "/p", { code: "A" })).toEqual({ kind: "refused", code: "PROMOCODE_EXPIRED" });
  send.mockResolvedValueOnce(new Response("<html>", { status: 502 }));
  expect(await changeNative(send, "DELETE", "/p")).toEqual({ kind: "refused", code: "UNAVAILABLE" });
  send.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await changeNative(send, "DELETE", "/p")).toEqual({ kind: "done" });
});
