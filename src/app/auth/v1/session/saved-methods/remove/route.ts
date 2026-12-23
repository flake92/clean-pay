import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({ id: z.number().int().min(1).max(2147483647) }).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_saved_method_remove", limit: 10 },
  async ({ input, send }) => nativeChangeReply(await changeNative(send, "DELETE",
    `/api/v1/saved-methods/me/${input.id}`)));
