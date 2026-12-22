import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({ merge_token: z.string().min(1).max(128) }).strict();

/** The single-use token proves that this customer owns both accounts. */
export const POST = nativeSessionRoute({ schema, action: "v1_account_merge", limit: 5 },
  async ({ input, send, syncEmail }) => {
    const result = await changeNative(send, "POST", "/api/v1/users/me/merge", { merge_token: input.merge_token });
    if (result.kind === "done") await syncEmail();
    return nativeChangeReply(result);
  });
