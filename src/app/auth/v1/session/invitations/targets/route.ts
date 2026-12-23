import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { redeemTargets } from "@/app/_composition/native-cabinet-pages";

/** The subscriptions that bonus days may extend. */
export const POST = nativeReadRoute({
  schema: z.object({}).strict(), action: "v1_redeem_targets", limit: 30,
  path: () => "/api/v1/referrals/me/redeem-targets", answer: redeemTargets,
});
