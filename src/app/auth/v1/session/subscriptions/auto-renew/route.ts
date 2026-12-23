import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { autoRenewal } from "@/app/_composition/native-cabinet-pages";

export const POST = nativeReadRoute({
  schema: z.object({ subscription_id: z.number().int().min(1).max(2147483647) }).strict(), action: "v1_auto_renew", limit: 60,
  path: input => `/api/v1/subscriptions/me/${input.subscription_id}/auto-renew`, answer: autoRenewal,
});
