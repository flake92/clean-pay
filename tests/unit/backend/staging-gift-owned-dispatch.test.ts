import { describe, expect, it, vi } from "vitest";
import { dispatchOwnedStagingGift, type GiftDispatchPorts, type OwnedGiftBinding, type GiftSnapshot } from "../../../scripts/remnashop-v1/staging-gift-owned-dispatch";

const t = Date.UTC(2026, 11, 13);
const subscriptionId = 24;
const origin = "https://gift.fixture.invalid";
const op = "084fd21b-25ac-4482-b29a-330c5ddcae9c";
const nonce = "41bd7f65-9498-4805-9647-abaf9517ad0f";
const binding: OwnedGiftBinding = {accountId: 7, origin, subscriptionId, panelId: 810, journalPanelId: nonce};
const before: GiftSnapshot = {panelId: 810, revision: "a".repeat(64), expiresAtMs: t + 86400000, state: "ACTIVE"};
const input = {subscriptionId, operationId: op, nonce, digest: "b".repeat(64)};

function setup() {
  const actor = {origin, accountId: 7, stillCurrent: vi.fn(async () => true)};
  const ports = {
    locate: vi.fn<GiftDispatchPorts["locate"]>().mockResolvedValue(binding),
    findExisting: vi.fn<GiftDispatchPorts["findExisting"]>().mockResolvedValue(null),
    snapshot: vi.fn<GiftDispatchPorts["snapshot"]>().mockResolvedValue(before),
    reserve: vi.fn<GiftDispatchPorts["reserve"]>().mockResolvedValue("DISPATCH_ONCE"),
    extendIfUnchanged: vi.fn<GiftDispatchPorts["extendIfUnchanged"]>().mockResolvedValue(undefined),
    hold: vi.fn<GiftDispatchPorts["hold"]>().mockResolvedValue(undefined),
  };
  return {actor, ports, execute: () => dispatchOwnedStagingGift(actor, input, ports, t)};
}
describe("unwired staging owned gift dispatch", () => {
  it("uses the actual owner mapping, reserves first, rechecks, and calls only one absolute update", async () => {
    const {ports, execute} = setup();
    expect(await execute()).toBe("PENDING");
    const reserved = ports.reserve.mock.calls[0]?.[0];
    expect(reserved).toMatchObject({binding, before, targetExpiryMs: t + 31 * 86400000, quoteHash: expect.stringMatching(/^[a-f0-9]{64}$/u)});
    expect(ports.locate).toHaveBeenCalledTimes(2);
    expect(ports.snapshot).toHaveBeenCalledTimes(2);
    expect(ports.extendIfUnchanged).toHaveBeenCalledExactlyOnceWith(reserved);
    expect(ports.reserve.mock.invocationCallOrder[0]).toBeLessThan(ports.extendIfUnchanged.mock.invocationCallOrder[0]!);
    expect(ports.hold).toHaveBeenCalledExactlyOnceWith(reserved);
  });
  it.each([{accountId: 8}, {origin: "https://else.fixture.invalid"}, {subscriptionId: 25}, {panelId: 0}])("rejects binding drift %o", async delta => {
    const {ports, execute} = setup();
    ports.locate.mockResolvedValue({...binding, ...delta});
    expect(await execute()).toBe("NOT_AVAILABLE");
    expect(ports.reserve).not.toHaveBeenCalled();
    expect(ports.extendIfUnchanged).not.toHaveBeenCalled();
  });
  it.each(["NOT_AVAILABLE", "DO_NOT_RESEND", "RECORDED"] as const)("never dispatches reservation %s", async status => {
    const {ports, execute} = setup();
    ports.reserve.mockResolvedValue(status);
    expect(await execute()).toBe(status === "DO_NOT_RESEND" ? "PENDING" : status);
    expect(ports.extendIfUnchanged).not.toHaveBeenCalled();
  });
  it("uses the journal for a prior delivery without reading or changing the new expiry", async () => {
    const {ports, execute} = setup();
    ports.findExisting.mockResolvedValue("RECORDED");
    expect(await execute()).toBe("RECORDED");
    expect(ports.snapshot).not.toHaveBeenCalled();
    expect(ports.reserve).not.toHaveBeenCalled();
    expect(ports.extendIfUnchanged).not.toHaveBeenCalled();
  });
  it("holds if the source revision changes after reservation", async () => {
    const {ports, execute} = setup();
    ports.snapshot.mockResolvedValueOnce(before).mockResolvedValueOnce({...before, revision: "c".repeat(64)});
    expect(await execute()).toBe("PENDING");
    expect(ports.extendIfUnchanged).not.toHaveBeenCalled();
    expect(ports.hold).toHaveBeenCalledTimes(1);
  });
  it("holds without external effect after logout between reserve and effect", async () => {
    const {actor, ports, execute} = setup();
    actor.stillCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await execute()).toBe("PENDING");
    expect(ports.extendIfUnchanged).not.toHaveBeenCalled();
    expect(ports.hold).toHaveBeenCalledTimes(1);
  });
  it("holds on uncertain reservation without guessing dispatch permission", async () => {
    const {ports, execute} = setup();
    ports.reserve.mockRejectedValue(new Error("lost reply"));
    expect(await execute()).toBe("PENDING");
    expect(ports.extendIfUnchanged).not.toHaveBeenCalled();
    expect(ports.hold).toHaveBeenCalledTimes(1);
  });
  it("holds uncertain transport without retry", async () => {
    const {ports, execute} = setup();
    ports.extendIfUnchanged.mockRejectedValue(new Error("lost reply"));
    expect(await execute()).toBe("PENDING");
    expect(ports.extendIfUnchanged).toHaveBeenCalledTimes(1);
    expect(ports.hold).toHaveBeenCalledTimes(1);
  });
});
