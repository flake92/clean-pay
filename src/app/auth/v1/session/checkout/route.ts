import { checkoutStore, nativeReply, nativeSessionRoute } from "@/app/_composition/native-session-route";
import { checkoutOrder, createCheckout } from "@/app/_composition/native-checkout-runtime";

export const POST = nativeSessionRoute({ schema: checkoutOrder, action: "v1_checkout_create", limit: 10 },
  async ({ input, userId, send }) => {
    const result = await createCheckout(userId, input, send, checkoutStore);
    if (result.kind === "created") {
      return nativeReply(201, { outcome: "created", order_id: result.orderId, payment_url: result.paymentUrl });
    }
    return result.kind === "session_ended" ? nativeReply(401) : nativeReply(409, { outcome: result.kind });
  });
