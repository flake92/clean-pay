import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { notificationFeed } from "@/app/_composition/native-cabinet-pages";

export const POST = nativeReadRoute({
  schema: z.object({}).strict(), action: "v1_notifications", limit: 60,
  path: () => "/api/v1/notifications/me", answer: notificationFeed,
});
