import { z } from "zod";

import { nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";
import { listPaymentMethods } from "@/app/_composition/native-checkout-runtime";

export const POST = nativeSessionRoute({ schema: z.object({}).strict(), action: "v1_checkout_methods", limit: 30 },
  async ({ send }) => {
    const result = await listPaymentMethods(send);
    if (result.kind === "listed") return nativeReply(200, { items: result.items });
    return result.kind === "session_ended" ? nativeReply(401) : nativeReply(502, { outcome: result.kind });
  });
