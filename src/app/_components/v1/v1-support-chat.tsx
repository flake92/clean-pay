"use client";

import type { ChatwootIdentityVerification, ChatwootSupportContext, ChatwootWidgetConfig } from "@/application/models/chatwoot";
import { useChatwootWidgetController } from "@/frontend/components/chatwoot-widget-controller";
import { loadChatwootSupportContextCached } from "@/frontend/lib/chatwoot";
import { callV1 } from "./v1-api";

const root = "/auth/v1/session/support";

// Outside the component: the controller restarts the chat when these functions change.
const verify = async () => (await callV1<{ result: ChatwootIdentityVerification }>(root + "/identity")).data?.result ?? "pending";
const context = (config: ChatwootWidgetConfig) => loadChatwootSupportContextCached(config.user.identifier, async () => {
  const { status, data } = await callV1<ChatwootSupportContext>(root + "/context");
  return status === 200 ? data : null;
});

/** The support chat of the RemnaShop 1.2 cabinet: the fork's server actions are closed in this mode. */
export function V1SupportChat({ config }: { config: ChatwootWidgetConfig }) {
  useChatwootWidgetController(config, context, verify);
  return null;
}
