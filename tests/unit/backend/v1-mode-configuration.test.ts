import { expect, it, vi } from "vitest";

import { POST as reconcile } from "@/app/api/internal/payments/reconcile/route";
import { getEnv, resetEnvForTests } from "@/backend/config/env";
import { createProductionReadinessGateway } from "@/backend/health/checks";
import { parseReconciliationBatch } from "../../../deploy/prod/reconciliation-batch.mjs";

function v1(values: Record<string, string> = {}) {
  for (const [name, value] of Object.entries({ CLEAN_PAY_REMNASHOP_API: "v1", CLEAN_PAY_V1_API_ORIGIN: "https://shop.test",
    CLEAN_PAY_V1_PROXY_SECRET: "p".repeat(32), ...values })) vi.stubEnv(name, value);
  resetEnvForTests();
}

it.each([
  [{ CLEAN_PAY_REMNASHOP_API: "V1" }, 'must be "v1" or empty'], [{ CLEAN_PAY_V1_API_ORIGIN: "http://shop.test" }, "https origin"],
  [{ CLEAN_PAY_V1_API_ORIGIN: "https://shop.test/api" }, "https origin"], [{ CLEAN_PAY_V1_PROXY_SECRET: "" }, "CLEAN_PAY_V1_PROXY_SECRET"],
])("refuses to start half configured: %o", (values, message) => {
  v1(values);
  expect(() => getEnv()).toThrow(message);
});

it.each([
  [200, { email: true, telegram_deeplink: false }, null], [200, { email: false, telegram_deeplink: false }, "no sign-in method"],
  [200, { ok: true }, "unexpected answer"], [404, {}, "returned 404"],
])("is ready only when customers can sign in (%i %o)", async (status, body, message) => {
  v1();
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(body, { status }));
  const checked = createProductionReadinessGateway().checkRemnashop(AbortSignal.timeout(1000));
  if (message) await expect(checked).rejects.toThrow(message);
  else await expect(checked).resolves.toBeUndefined();
});

it("leaves the fork's unfinished payments alone and keeps the worker healthy", async () => {
  v1();
  const upstream = vi.spyOn(globalThis, "fetch");
  const call = (secret: string) => reconcile(new Request("https://pay.test/api/internal/payments/reconcile", {
    method: "POST", headers: { "x-clean-pay-reconciliation-secret": secret },
  }));
  const response = await call("test-payment-reconciliation-secret");
  expect(response.status).toBe(200);
  expect(parseReconciliationBatch(await response.json())).toMatchObject({ claimed: 0, backlog: { due: 0 } });
  expect((await call("wrong")).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
});
