"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button, Message } from "@/frontend/components/sakai/form-foundation";
import { nativeMarketingUnsubscribeAction } from "@/app/actions/native-marketing-unsubscribe";
import { nativeMarketingNonceFromFragment } from "@/shared/edge/native-marketing-unsubscribe";

type State = "idle" | "pending" | "success" | "invalid" | "unavailable";

export function NativeMarketingUnsubscribePanel() {
  const router = useRouter();
  const inFlight = useRef(false);
  const pendingNonce = useRef<string | null>(null);
  const [state, setState] = useState<State>("idle");

  async function confirm() {
    if (inFlight.current) return;
    const nonce = pendingNonce.current ??
      nativeMarketingNonceFromFragment(new URLSearchParams(window.location.hash.slice(1)));
    if (!nonce) { setState("invalid"); return; }
    inFlight.current = true;
    pendingNonce.current = nonce;
    setState("pending");
    try {
      // Clear before dispatch so the server-action router starts with a clean URL.
      if (window.location.hash) {
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      }
      const status = await nativeMarketingUnsubscribeAction(nonce);
      if (status === 204 || status === 400) {
        pendingNonce.current = null;
        // Cookie mutation re-renders this route. Update the router's canonical
        // URL as well, so it cannot restore the spent confirmation fragment.
        router.replace(window.location.pathname + window.location.search, { scroll: false });
      }
      setState(status === 204 ? "success" : status === 400 ? "invalid" : "unavailable");
    } catch {
      setState("unavailable");
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <div className="flex flex-column gap-3 align-items-center text-center">
      {state === "success" ? (
        <Message severity="success" text="Вы отписались от маркетинговых рассылок." />
      ) : (
        <>
          {state === "invalid" ? <Message severity="warn" text="Ссылка для отписки недействительна." /> : null}
          {state === "unavailable" ? <Message severity="warn" text="Не удалось отписаться. Попробуйте позже." /> : null}
          <Button
            disabled={state === "pending" || state === "invalid"}
            label="Отписаться от маркетинговых рассылок"
            loading={state === "pending"}
            onClick={() => void confirm()}
          />
        </>
      )}
    </div>
  );
}
