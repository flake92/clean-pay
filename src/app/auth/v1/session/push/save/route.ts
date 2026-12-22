import { z } from "zod";

import { savePushDevice } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({
  endpoint: z.url({ protocol: /^https$/u }).max(2048),
  p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,128}={0,2}$/u),
  auth: z.string().regex(/^[A-Za-z0-9_-]{16,64}={0,2}$/u),
}).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_push_save", limit: 20 },
  async ({ input, send }) => nativeChangeReply(await savePushDevice(send, input)));
