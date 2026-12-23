import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({}).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_sign_out_others", limit: 5 },
  async ({ send }) => nativeChangeReply(await changeNative(send, "POST",
    "/api/v1/auth/sessions/actions/revoke-others")));
