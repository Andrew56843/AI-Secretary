import type { RealtimeModel, RealtimeVoice } from "../types";
import { supportsVoice } from "./voice-catalog";

export function voicePreviewUrl(model: RealtimeModel, voice: RealtimeVoice) {
  if (!supportsVoice(model, voice)) return null;
  const directory = model === "gpt-live-1.1" ? "/voice-previews/live-1.1" : "/voice-previews";
  return `${directory}/${voice}.mp3?v=2`;
}
