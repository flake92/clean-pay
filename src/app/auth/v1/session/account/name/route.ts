import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({ name: z.string().trim().min(1).max(64) }).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_account_name", limit: 10 },
  async ({ input, send }) => nativeChangeReply(await changeNative(send, "PATCH", "/api/v1/users/me", { name: input.name })));
