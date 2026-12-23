import { z } from "zod";

import { changeNative } from "@/app/_composition/native-checkout-runtime";
import { nativeChangeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";

const schema = z.object({ revision_ids: z.array(z.number().int().positive().safe()).min(1).max(20) }).strict();

/** RemnaShop counts it only if these are exactly the texts it still asks for. */
export const POST = nativeSessionRoute({ schema, action: "v1_consents_accept", limit: 10 },
  async ({ input, send }) => nativeChangeReply(await changeNative(send, "POST",
    "/api/v1/cabinet/legal/actions/accept", { locale: "ru", revision_ids: input.revision_ids })));
