import { z } from "zod";

import { callNative } from "./native-account";
import { changeNative } from "./native-cabinet";
import type { NativeSend } from "./native-checkout";

/** Browser push of the customer's devices. RemnaShop ties each one to the session that enabled it. */
const root = "/api/v1/notifications/me";
const publicKey = z.object({ public_key: z.string().regex(/^[A-Za-z0-9_-]{80,128}$/u).nullable() });
const devices = z.object({ items: z.array(z.object({ id: z.number().int().positive(), endpoint: z.string().max(4096) })).max(200) });

export const readPushKey = (send: NativeSend) => callNative(send, root + "/push/public-key", publicKey);

export const savePushDevice = (send: NativeSend, device: { endpoint: string; p256dh: string; auth: string }) =>
  changeNative(send, "POST", root + "/push-subscriptions", {
    endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth },
  });

/** A browser knows only its endpoint, RemnaShop deletes by number. Nothing to delete is a success. */
export async function removePushDevice(send: NativeSend, endpoint: string) {
  const known = await callNative(send, root + "/push-subscriptions", devices);
  if (known.kind !== "done") return known;
  const device = known.data.items.find(item => item.endpoint === endpoint);
  return device ? changeNative(send, "DELETE", `${root}/push-subscriptions/${device.id}`) : { kind: "done" } as const;
}
