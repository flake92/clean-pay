import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { invitationLinks } from "@/app/_composition/native-cabinet-pages";

export const POST = nativeReadRoute({
  schema: z.object({}).strict(), action: "v1_invitation_links", limit: 30,
  path: () => "/api/v1/referrals/me/invites", answer: invitationLinks,
});
