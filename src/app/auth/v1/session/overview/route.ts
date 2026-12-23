import { z } from "zod";

import { loadNativeOverview } from "@/app/_composition/native-checkout-runtime";
import { nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

export const POST = nativeSessionRoute({ schema: z.object({}).strict(), action: "v1_overview", limit: 60 },
  async ({ send }) => {
    const result = await loadNativeOverview(send, false);
    if (result.kind === "ready") return nativeReply(200, result.overview);
    return nativeReply(result.kind === "session_ended" ? 401 : 502);
  });
