import { z } from "zod";

import { nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";
import { cancelUpstreamResponseBody, readBoundedJsonFromUnknown } from "@/app/_composition/remnashop-v1-runtime";
import { baseCatalog } from "../schema";

const schema = z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u) }).strict();

/** The plan behind a shared link, including plans that are sold only by link. */
export const POST = nativeSessionRoute({ schema, action: "v1_catalog_plan", limit: 30 }, async ({ input, send }) => {
  const response = await send("/api/v1/plans/catalog?plan_code=" + encodeURIComponent(input.code), { method: "GET", timeoutMs: 5000 });
  if (response.status !== 200) {
    await cancelUpstreamResponseBody(response);
    return nativeReply(response.status === 401 ? 401 : 502);
  }
  const catalog = baseCatalog.safeParse(await readBoundedJsonFromUnknown(response, { maxBytes: 65536 }));
  return catalog.success ? nativeReply(200, { items: catalog.data.items }) : nativeReply(502);
});
