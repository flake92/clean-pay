import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({ subscription_id: z.number().int().min(1).max(2147483647) }).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_devices_clear", limit: 10 },
  async ({ input, send }) => nativeChangeReply(await changeNative(send, "POST",
    `/api/v1/subscriptions/me/${input.subscription_id}/devices/bulk/delete`)));
