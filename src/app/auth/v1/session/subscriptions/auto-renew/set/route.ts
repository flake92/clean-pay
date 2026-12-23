import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.discriminatedUnion("enabled", [
  z.object({ subscription_id: z.number().int().min(1).max(2147483647), enabled: z.literal(false) }).strict(),
  // The customer agrees to exactly the terms that were on the screen.
  z.object({ subscription_id: z.number().int().min(1).max(2147483647), enabled: z.literal(true), terms_id: z.string().min(1).max(200) }).strict(),
]);

export const POST = nativeSessionRoute({ schema, action: "v1_auto_renew_set", limit: 10 },
  async ({ input, send }) => nativeChangeReply(await changeNative(send, "PUT",
    `/api/v1/subscriptions/me/${input.subscription_id}/auto-renew`, input.enabled ? { enabled: true, terms_id: input.terms_id } : { enabled: false })));
