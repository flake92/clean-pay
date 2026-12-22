import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({ email: z.string().trim().toLowerCase().max(255).email() }).strict();

export const POST = nativeSessionRoute({ schema, action: "v1_account_email_code", limit: 3 },
  async ({ input, send }) => nativeChangeReply(await changeNative(send, "POST",
    "/api/v1/users/me/identities/email/code", { email: input.email, locale: "ru" })));
