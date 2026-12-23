import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { legalDocuments } from "@/app/_composition/native-cabinet-pages";

export const POST = nativeReadRoute({
  schema: z.object({}).strict(), action: "v1_documents", limit: 30,
  path: () => "/api/v1/legal/documents?locale=ru", answer: legalDocuments,
});
