import { afterEach, expect, it, vi } from "vitest";
import { makeNativeOrderPostgresRehearsal } from "../../../scripts/remnashop-v1/native-order-postgres-rehearsal";
import type { NativeOrderIntent } from "../../../scripts/remnashop-v1/native-checkout-rehearsal";

const input: NativeOrderIntent = {
  accountId: 7, operationId: "11b40da9-e380-46ec-8d48-71226228f010",
  planId: 8, durationDays: 30, amountMinor: 1250, currency: "RUB", gateway: "YOOKASSA",
};
const fixture = () => {
  const query = vi.fn<Parameters<typeof makeNativeOrderPostgresRehearsal>[0]>();
  return { query, adapter: makeNativeOrderPostgresRehearsal(query, "fixture-only") };
};
afterEach(() => vi.unstubAllEnvs());

it("constructs no adapter or query outside test or with a malformed connector", () => {
  const query = vi.fn();
  expect(() => makeNativeOrderPostgresRehearsal(query, "Invalid connector")).toThrow();
  vi.stubEnv("NODE_ENV", "production");
  expect(() => makeNativeOrderPostgresRehearsal(query, "fixture-only")).toThrow();
  expect(query).not.toHaveBeenCalled();
});

it("queries the owner's exact operation and terms without writes", async () => {
  const { query, adapter } = fixture();
  query.mockResolvedValueOnce([{ decision: "ALREADY_CONFIRMED", confirmed_order_id: "87" }]);
  expect(await adapter.findOperation(input)).toEqual({ kind: "confirmed", orderId: 87 });
  expect(query).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^SELECT CASE/u),
    ["fixture-only", 7, input.operationId, 8, 30, 1250, "RUB"],
  );
});

it("rejects malformed or ambiguous database replies rather than issuing a new claim", async () => {
  const { query, adapter } = fixture();
  query.mockResolvedValueOnce([{ decision: "ALREADY_CONFIRMED", confirmed_order_id: "9007199254740992" }]);
  expect(await adapter.findOperation(input)).toEqual({ kind: "do_not_resend" });
  query.mockResolvedValueOnce([{ decision: "DISPATCH_ONCE", confirmed_order_id: 87 }]);
  expect(await adapter.claim(input)).toEqual({ kind: "do_not_resend" });
  query.mockResolvedValueOnce([{ decision: "DISPATCH_ONCE", confirmed_order_id: null }, {}]);
  expect(await adapter.claim(input)).toEqual({ kind: "do_not_resend" });
  query.mockResolvedValueOnce([{ confirmed: 1 }]);
  expect(await adapter.confirmDirectReceipt(input, input.operationId, 87)).toBe(false);
});

it("records unknown dispatch against the exact owner, operation and original claim", async () => {
  const { query, adapter } = fixture();
  query.mockResolvedValueOnce([{ mark_unknown: true }]);
  const claim = "75276d03-e380-46ec-8d48-67226228f040";
  await adapter.markUnknown(input, claim);
  expect(query).toHaveBeenCalledExactlyOnceWith(
    "SELECT cleanpay_native_order_rehearsal.mark_unknown($1,$2,$3,$4)",
    ["fixture-only", 7, input.operationId, claim],
  );
});

it("distinguishes no record from conflicting or ambiguous records", async () => {
  const { query, adapter } = fixture();
  query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ decision: "REQUEST_CONFLICT" }])
    .mockResolvedValueOnce([{}, {}]);
  expect(await adapter.findOperation(input)).toEqual({ kind: "missing" });
  expect(await adapter.findOperation(input)).toEqual({ kind: "conflict" });
  expect(await adapter.findOperation(input)).toEqual({ kind: "do_not_resend" });
  expect(await adapter.confirmDirectReceipt(input, input.operationId, 0)).toBe(false);
  expect(query).toHaveBeenCalledTimes(3);
});
