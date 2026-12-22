import { z } from "zod";

import { verifyEmailLink } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({
  email: z.string().trim().toLowerCase().max(255).email(), code: z.string().regex(/^\d{6}$/u),
}).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_account_email_verify", limit: 10 },
  async ({ input, send, syncEmail }) => {
    const result = await verifyEmailLink(send, input.email, input.code);
    if (result.kind !== "done") return nativeChangeReply(result);
    if (result.data.status === "linked") await syncEmail();
    return nativeReply(200, result.data);
  });
