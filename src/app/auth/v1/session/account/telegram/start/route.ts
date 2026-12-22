import { z } from "zod";

import { startTelegramLink } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

export const POST = nativeSessionRoute({ schema: z.object({}).strict(), action: "v1_account_telegram_start", limit: 5 },
  async ({ send }) => {
    const result = await startTelegramLink(send);
    return result.kind === "done" ? nativeReply(200, result.data) : nativeChangeReply(result);
  });
