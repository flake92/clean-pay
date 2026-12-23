import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { pendingDocuments } from "@/app/_composition/native-cabinet-pages";

export const POST = nativeReadRoute({
  schema: z.object({}).strict(), action: "v1_consents", limit: 30,
  path: () => "/api/v1/cabinet/legal/pending?locale=ru", answer: pendingDocuments,
});
