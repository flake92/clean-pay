import { z } from "zod";

import { nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";
import { loadNativeSupportContext } from "@/app/_composition/native-support-chat";

export const POST = nativeSessionRoute({ schema: z.object({}).strict(), action: "v1_support_context", limit: 30 },
  async ({ userId, send }) => {
    const context = await loadNativeSupportContext(userId, send);
    return context ? nativeReply(200, context) : nativeReply(502);
  });
