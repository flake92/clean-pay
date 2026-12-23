import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({
  subscription_id: z.number().int().min(1).max(2147483647), days: z.number().int().min(1).max(3650),
}).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_redeem_days", limit: 10 },
  async ({ input, send }) => nativeChangeReply(await changeNative(send, "POST",
    "/api/v1/referrals/me/actions/redeem-days", input)));
