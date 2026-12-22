import { z } from "zod";

import { removePushDevice } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({ endpoint: z.url({ protocol: /^https$/u }).max(2048) }).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_push_remove", limit: 20 },
  async ({ input, send }) => nativeChangeReply(await removePushDevice(send, input.endpoint)));
