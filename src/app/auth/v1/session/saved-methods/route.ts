import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { savedMethods } from "@/app/_composition/native-cabinet-pages";

export const POST = nativeReadRoute({
  schema: z.object({}).strict(), action: "v1_saved_methods", limit: 30,
  path: () => "/api/v1/saved-methods/me", answer: savedMethods,
});
