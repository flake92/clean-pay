import { z } from "zod";

import { nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";
import { verifyNativeSupportChat } from "@/app/_composition/native-support-chat";

export const POST = nativeSessionRoute({ schema: z.object({}).strict(), action: "v1_support_identity", limit: 30 },
  async ({ userId }) => nativeReply(200, { result: await verifyNativeSupportChat(userId) }));
