import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({ kind: z.enum(["TELEGRAM", "EMAIL", "GOOGLE", "YANDEX"]) }).strict();

/** RemnaShop itself refuses to remove the last way in. */
export const POST = nativeSessionRoute({ schema, action: "v1_account_unlink", limit: 5 },
  async ({ input, send, syncEmail }) => {
    const result = await changeNative(send, "DELETE", "/api/v1/users/me/identities/" + input.kind.toLowerCase());
    if (result.kind === "done" && input.kind === "EMAIL") await syncEmail();
    return nativeChangeReply(result);
  });
