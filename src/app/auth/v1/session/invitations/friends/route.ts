import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { invitedPage } from "@/app/_composition/native-cabinet-pages";

export const POST = nativeReadRoute({
  schema: z.object({ page: z.number().int().min(1).max(1000) }).strict(), action: "v1_invited", limit: 60,
  path: input => `/api/v1/referrals/me/invited?page=${input.page}&page_size=20`, answer: invitedPage,
});
