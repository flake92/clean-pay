import { z } from "zod";

import { nativeReadRoute } from "@/app/_composition/native-session-route";
import { paymentPage } from "@/app/_composition/native-cabinet-pages";

export const POST = nativeReadRoute({
  schema: z.object({ page: z.number().int().min(1).max(1000) }).strict(), action: "v1_payments", limit: 60,
  path: input => `/api/v1/transactions/me?page=${input.page}&page_size=20`, answer: paymentPage,
});
