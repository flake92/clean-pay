import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const redis = vi.hoisted(() => ({ command: vi.fn() }));
vi.mock("@/backend/cache/redis", () => ({ redisCommand: redis.command }));
vi.mock("@/backend/config/env", () => ({
  getEnv: () => ({ webRefreshKeyring: { primary: { id: "fixture", secret: "synthetic-key-for-this-unit-test" }, previous: [] } }),
}));

import {
  loadNativeMergePreview,
  nativeMergePreview,
  saveNativeMergePreview,
} from "@/backend/integrations/remnashop/native-merge-preview";

const now = Date.parse("2026-01-10T12:00:00Z");
const base = {
  origin: new URL("https://stock.test"),
  session: "synthetic-session",
  actor: { id: 5, telegram_id: 7 },
  sessionExpiresAt: now + 30_000,
  email: "fixture@merge.test",
  preview: nativeMergePreview.parse({
    status: "merge_required",
    merge_token: "fixture-token",
    expires_in: 300,
    other: { subscriptions: 1, transactions: 2, referrals: 0 },
  }),
};

describe("native merge preview storage", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now });
    redis.command.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  async function save(sessions = base) {
    redis.command.mockResolvedValueOnce("OK");
    const result = await saveNativeMergePreview(sessions);
    if (!result) throw new Error("expected synthetic preview");
    const [, key, envelope] = redis.command.mock.calls.at(-1)![0] as [string, string, string];
    return { result, key, envelope };
  }

  it("uses a separate opaque handle, encrypted envelope, and session-capped TTL", async () => {
    const { result, key, envelope } = await save();
    expect(result).toEqual({ handle: expect.stringMatching(/^[a-f0-9]{64}$/), expiresIn: 30, other: base.preview.other });
    expect(key).not.toContain(result.handle);
    expect(envelope).toMatch(/^v2\./);
    expect(envelope).not.toContain(base.preview.merge_token);
    expect(envelope).not.toContain(base.email);
    expect(redis.command).toHaveBeenLastCalledWith(["SET", key, envelope, "NX", "EX", 30]);
    redis.command.mockResolvedValueOnce(envelope);
    await expect(loadNativeMergePreview({ ...base, handle: result.handle })).resolves.toEqual({
      mergeToken: base.preview.merge_token, mailbox: base.email, expiresAt: now + 30_000,
    });
    expect(redis.command).toHaveBeenLastCalledWith(["GET", key]);
  });

  it("caps a longer preview at two minutes and refuses storage after expiry or collision", async () => {
    const { result } = await save({ ...base, sessionExpiresAt: now + 300_000 });
    expect(result.expiresIn).toBe(120);
    redis.command.mockClear();
    await expect(saveNativeMergePreview({ ...base, sessionExpiresAt: now + 500 })).resolves.toBeNull();
    expect(redis.command).not.toHaveBeenCalled();
    redis.command.mockResolvedValueOnce(null);
    await expect(saveNativeMergePreview(base)).resolves.toBeNull();
    expect(redis.command).toHaveBeenCalledTimes(1);
  });

  it("rejects foreign session, identity, or origin when presented with a synthetic record", async () => {
    const { result, envelope } = await save();
    for (const scope of [
      { session: "other-session" },
      { actor: { id: 50, telegram_id: 7 } },
      { actor: { id: 5, telegram_id: 70 } },
      { origin: new URL("https://elsewhere.test") },
    ]) {
      redis.command.mockResolvedValueOnce(envelope);
      await expect(loadNativeMergePreview({ ...base, ...scope, handle: result.handle })).resolves.toBeNull();
    }
  });

  it("rejects invalid handles, absent records, malformed records, and expired records", async () => {
    await expect(loadNativeMergePreview({ ...base, handle: "invalid" })).resolves.toBeNull();
    expect(redis.command).not.toHaveBeenCalled();
    const { result, envelope } = await save();
    for (const stored of [null, "not-v2", "v2.invalid", "v2." + "a".repeat(2050)]) {
      redis.command.mockResolvedValueOnce(stored);
      await expect(loadNativeMergePreview({ ...base, handle: result.handle })).resolves.toBeNull();
    }
    vi.setSystemTime(now + 30_000);
    redis.command.mockResolvedValueOnce(envelope);
    await expect(loadNativeMergePreview({ ...base, handle: result.handle })).resolves.toBeNull();
  });
});
