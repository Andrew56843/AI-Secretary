export const REALTIME_MODELS = ["gpt-realtime-mini", "gpt-realtime-2", "gpt-live-1.1"] as const;
export const PRIMARY_REALTIME_MODELS = ["gpt-realtime-2", "gpt-live-1.1"] as const;
export const DEFAULT_PRIMARY_MODEL = "gpt-live-1.1";
export type PrimaryRealtimeModel = (typeof PRIMARY_REALTIME_MODELS)[number];

export function isPrimaryRealtimeModel(model: string): model is PrimaryRealtimeModel {
  return PRIMARY_REALTIME_MODELS.some((primary) => primary === model);
}

export function resolveSelectedVoiceModel(model: string | null | undefined, primary: PrimaryRealtimeModel = DEFAULT_PRIMARY_MODEL) {
  if (model == null || isPrimaryRealtimeModel(model)) return primary;
  if (model === "gpt-realtime-mini") return model;
  throw new Error("UNSUPPORTED_REALTIME_MODEL");
}

export function availableRealtimeModels(primary: PrimaryRealtimeModel = DEFAULT_PRIMARY_MODEL) {
  return ["gpt-realtime-mini", primary] as const;
}
