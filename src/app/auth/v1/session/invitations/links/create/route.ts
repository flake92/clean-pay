import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({}).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_invitation_link_create", limit: 10 },
  async ({ send }) => nativeChangeReply(await changeNative(send, "POST",
    "/api/v1/referrals/me/invites")));
