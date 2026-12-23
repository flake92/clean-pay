"use client";

import { useEffect, useSyncExternalStore } from "react";

import { callV1 } from "./v1-api";

export type Subscription = {
  id: number; status: "ACTIVE" | "LIMITED" | "EXPIRED" | "DISABLED"; is_trial: boolean; is_unlimited: boolean;
  expire_at: string; grace_until?: string | null; effective_traffic_limit: number; effective_device_limit: number;
  used_traffic?: number | null; plan_name: string; plan_id: number; paused_by_channel_leave: boolean; traffic_limit_strategy?: string;
  held?: boolean; hold_until?: string | null; hold_reason?: string | null; hold_comment?: string | null;
};
export type ReferralProgram = {
  enabled: boolean; reward_type: "POINTS" | "EXTRA_DAYS"; reward_strategy: string; accrual_strategy: string;
  reward_amounts: Record<string, string>; max_level: number; invitee_reward_type: "POINTS" | "EXTRA_DAYS"; invitee_reward_amount: number;
  invitee_reward_trigger?: string; link_mode?: string; invite_max_active?: number;
};
export type Overview = {
  profile: { id: number; email: string | null; name?: string | null; personal_discount?: number; purchase_discount?: number; loyalty_discount?: number };
  subscriptions: Subscription[];
  referral: { referral_code: string | null; points: string; bonus_days: number; counts_by_level?: Record<string, number>; program?: ReferralProgram } | null;
  trial: { plan_name?: string | null; duration_days?: number | null } | null;
  shop?: {
    max_active_subscriptions: number | null; payments_enabled: boolean; device_single_reset_enabled: boolean;
    device_all_reset_enabled: boolean; link_reset_enabled: boolean; device_all_reset_changes_link?: boolean; referral_reset_enabled: boolean;
    bot_username: string | null; channel_url: string | null; support_telegram: string | null; support_url: string | null;
  } | null;
  unread?: number;
};
type State = { overview: Overview | null; failed: boolean };

// One copy for the frame and every page of the cabinet: moving between pages shows it at once and refreshes it behind.
const empty: State = { overview: null, failed: false };
let state = empty;
let request: Promise<void> | null = null;
let loadedAt = 0;
const freshFor = 15_000;
const listeners = new Set<() => void>();
function publish(next: State) { state = next; listeners.forEach(listener => listener()); }

async function load() {
  const result = await callV1<Overview>("/auth/v1/session/overview");
  if (result.status === 401) return;
  if (result.status === 200 && result.data) loadedAt = Date.now();
  publish(result.status === 200 && result.data ? { overview: result.data, failed: false } : { ...state, failed: true });
}
/** After a change pass fresh: an answer already on its way may not know about it. */
export async function refreshOverview(fresh = false) {
  if (request && fresh) await request;
  request ??= load().finally(() => { request = null; });
  return request;
}
export const forgetOverview = () => publish(empty);
export function markFeedRead() {
  if (state.overview?.unread) publish({ ...state, overview: { ...state.overview, unread: 0 } });
}

export function useOverview() {
  const current = useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => state, () => empty);
  useEffect(() => { if (!state.overview || state.failed || Date.now() - loadedAt > freshFor) void refreshOverview(); }, []);
  return current;
}
