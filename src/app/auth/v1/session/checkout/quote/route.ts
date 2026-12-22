import { nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";
import { checkoutSelection, quoteCheckout } from "@/app/_composition/native-checkout-runtime";

export const POST = nativeSessionRoute({ schema: checkoutSelection, action: "v1_checkout_quote", limit: 40 },
  async ({ input, send }) => {
    const result = await quoteCheckout(send, input);
    if (result.kind === "quoted") return nativeReply(200, result.quote);
    return result.kind === "session_ended" ? nativeReply(401) : nativeReply(409, { outcome: result.kind });
  });
