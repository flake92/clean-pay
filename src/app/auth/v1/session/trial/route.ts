import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

export const POST = nativeSessionRoute({ schema: z.object({}).strict(), action: "v1_trial", limit: 5 },
  async ({ send }) => nativeChangeReply(await changeNative(send, "POST", "/api/v1/subscriptions/me/actions/activate-trial")));
