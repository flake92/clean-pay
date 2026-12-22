import type { PushApi } from "@/frontend/hooks/use-push-notifications-controller";
import { callV1, reason } from "./v1-api";

const root = "/auth/v1/session/push";

export const v1Push: PushApi = {
  // RemnaShop ties a device to the session, so a new sign-in must register it again.
  registerOnEveryVisit: true,
  async setup() {
    const result = await callV1<{ public_key: string | null }>(root + "/setup");
    return result.status === 200 && result.data?.public_key
      ? { status: "ready", publicKey: result.data.public_key } : { status: "unavailable" };
  },
  async save({ endpoint, p256dh, auth }) {
    const result = await callV1<{ code?: string }>(root + "/save", { endpoint, p256dh, auth });
    return result.status === 204
      ? { ok: true, message: "Уведомления на этом устройстве включены." }
      : { ok: false, message: reason(result.data?.code) };
  },
  remove: endpoint => callV1(root + "/remove", { endpoint }, 5000),
};
