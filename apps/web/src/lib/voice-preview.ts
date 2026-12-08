import type { RealtimeModel, RealtimeVoice } from "../types";

export function voicePreviewUrl(model: RealtimeModel, voice: RealtimeVoice) {
  const directory = model === "gpt-live-1.1" ? "/voice-previews/live-1.1" : "/voice-previews";
  return `${directory}/${voice}.mp3`;
}
