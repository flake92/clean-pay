import { z } from "zod";

import { readTelegramLink } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u) }).strict();

/** 202: not answered in the bot yet. The token works only for the account that asked. */
export const POST = nativeSessionRoute({ schema, action: "v1_account_telegram_check", limit: 60 },
  async ({ input, send }) => {
    const result = await readTelegramLink(send, input.token);
    if (result.kind !== "done") return nativeChangeReply(result);
    return result.data.result ? nativeReply(200, result.data.result) : nativeReply(202);
  });
