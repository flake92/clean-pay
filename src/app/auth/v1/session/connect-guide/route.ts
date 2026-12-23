import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { connectGuide } from "@/app/_composition/native-cabinet-pages";

export const POST = nativeReadRoute({
  schema: z.object({}).strict(), action: "v1_connect_guide", limit: 30,
  path: () => "/api/v1/shop/connect-guide", answer: connectGuide,
});
