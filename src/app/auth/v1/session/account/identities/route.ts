import { z } from "zod";

import { listIdentities } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

export const POST = nativeSessionRoute({ schema: z.object({}).strict(), action: "v1_account_identities", limit: 30 },
  async ({ send }) => {
    const result = await listIdentities(send);
    return result.kind === "done" ? nativeReply(200, result.data) : nativeChangeReply(result);
  });
