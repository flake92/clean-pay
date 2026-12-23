import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({}).strict();

/** A new invitation code: links with the old one stop working. */
export const POST = nativeSessionRoute({ schema, action: "v1_referral_reset", limit: 5 },
  async ({ send }) => nativeChangeReply(await changeNative(send, "POST",
    "/api/v1/referrals/me/actions/reset-code")));
