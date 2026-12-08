export const REALTIME_MODELS = ["gpt-realtime-mini", "gpt-realtime-2", "gpt-live-1.1"] as const;

export function canUseRealtimeModel(model: string, userId: string, liveAllowedUserIds?: string) {
  if (model !== "gpt-live-1.1") return true;
  return Boolean(userId) && Boolean(liveAllowedUserIds?.split(",").some((id) => id.trim() === userId));
}

export function availableRealtimeModels(userId: string, liveAllowedUserIds?: string) {
  return REALTIME_MODELS.filter((model) => canUseRealtimeModel(model, userId, liveAllowedUserIds));
}
