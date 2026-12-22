import { loadChatwootSupportContext } from "@/application/support/load-chatwoot-context";
import { verifyChatwootIdentity } from "@/application/support/verify-chatwoot-identity";
import { loadNativeOverview } from "@/backend/integrations/remnashop/native-cabinet";
import type { NativeSend } from "@/backend/integrations/remnashop/native-checkout";
import { createProductionChatwootIdentityGateway } from "@/backend/integrations/support/chatwoot-identity-gateway";
import {
  ChatwootIdentityCapacityError, createChatwootIdentityRequestGuard,
} from "@/backend/integrations/support/chatwoot-identity-request-guard";

const guard = createChatwootIdentityRequestGuard();
const chatwoot = createProductionChatwootIdentityGateway(guard);

/** The name a RemnaShop 1.2 customer has in Chatwoot; the shop's bare number could meet a fork user. */
export const supportChatUserId = (userId: number) => `remnashop-${userId}`;

/** Whose chat this browser holds. The v1 session replaces the fork session the usual gateway reads. */
export async function verifyNativeSupportChat(userId: number) {
  const id = supportChatUserId(userId);
  try {
    return await guard.runAction(() => verifyChatwootIdentity({
      loadActor: async () => ({ status: "authenticated", userId: id, sessionId: id }),
      loadConversationToken: chatwoot.loadConversationToken,
      probeContactIdentity: chatwoot.probeContactIdentity,
    }, id));
  } catch (error) {
    if (error instanceof ChatwootIdentityCapacityError) return "pending" as const;
    throw error;
  }
}

/** What the operator sees beside the chat: the longest subscription and the last orders. */
export async function loadNativeSupportContext(userId: number, send: NativeSend) {
  const id = supportChatUserId(userId);
  const loaded = loadNativeOverview(send).then(result => {
    if (result.kind !== "ready") throw new Error("Overview is unavailable");
    return result.overview;
  });
  return loadChatwootSupportContext({
    loadActor: async () => ({ userId: id }),
    loadSubscription: async () => {
      const [item] = (await loaded).subscriptions.toSorted((a, b) => Date.parse(b.expire_at) - Date.parse(a.expire_at));
      return item ? { status: item.status, planName: item.plan_name, expiresAt: item.expire_at, isTrial: item.is_trial } : null;
    },
    loadRecentPayments: async (_, limit) => {
      const { orders } = await loaded;
      if (!orders) throw new Error("Orders are unavailable");
      return {
        synchronizedAt: new Date().toISOString(),
        records: orders.slice(0, limit).map(order => ({
          status: order.status, finalAmount: order.final_price, currency: order.currency, gatewayType: "",
          planName: order.plan_name, createdAt: order.created_at ?? "",
        })),
      };
    },
  });
}
