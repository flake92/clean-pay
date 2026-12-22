import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

// Gift codes sold before the move are ordinary single-use codes here.
const schema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{1,64}$/u),
  subscription_id: z.number().int().min(1).max(2147483647).nullable(),
}).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_promocode", limit: 10 },
  async ({ input, send }) => nativeChangeReply(await changeNative(send, "POST", "/api/v1/promocodes/activations",
    { code: input.code, target_subscription_id: input.subscription_id })));
