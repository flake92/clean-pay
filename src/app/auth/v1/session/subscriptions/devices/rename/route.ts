import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({
  subscription_id: z.number().int().min(1).max(2147483647), hwid: z.string().min(1).max(256), name: z.string().trim().min(1).max(64),
}).strict().refine(value => value.hwid !== "." && value.hwid !== "..");

export const POST = nativeSessionRoute({ schema, action: "v1_device_rename", limit: 20 },
  async ({ input, send }) => nativeChangeReply(await changeNative(send, "PUT",
    `/api/v1/subscriptions/me/${input.subscription_id}/devices/${encodeURIComponent(input.hwid)}/name`, { name: input.name })));
