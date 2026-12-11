import catalog from "../../../../packages/voice-catalog.json";
import type { RealtimeModel, RealtimeVoice } from "../types";

export type VoiceOption = (typeof catalog.voices)[number];
export type VoiceDrafts = Partial<Record<RealtimeModel, RealtimeVoice>>;
type VoiceSelection = { realtimeModel: RealtimeModel; voice: RealtimeVoice; voiceDrafts?: VoiceDrafts };

export const commonVoiceOptions = catalog.voices.filter((voice) => !voice.liveOnly);
export const liveOnlyVoiceOptions = catalog.voices.filter((voice) => voice.liveOnly);

export function voiceOptionsForModel(model: RealtimeModel) {
  return model === "gpt-live-1.1" ? catalog.voices : commonVoiceOptions;
}

export function voiceDescription(voice: VoiceOption) {
  if (!voice.liveOnly) return voice.description;
  if (voice.presentation === "masculine") return "Мужской тембр";
  if (voice.presentation === "feminine") return "Женский тембр";
  return "Нейтральный тембр";
}

export function supportsVoice(model: RealtimeModel, voice: RealtimeVoice) {
  return voiceOptionsForModel(model).some((option) => option.id === voice);
}

export function voiceForModel(model: RealtimeModel, voice: RealtimeVoice) {
  return supportsVoice(model, voice) ? voice : catalog.fallbackVoice;
}

export function switchVoiceModel<T extends VoiceSelection>(form: T, model: RealtimeModel): Omit<T, keyof VoiceSelection> & VoiceSelection {
  if (form.realtimeModel === model) return form;

  const voiceDrafts = { ...form.voiceDrafts, [form.realtimeModel]: form.voice };
  return {
    ...form,
    realtimeModel: model,
    voice: voiceForModel(model, voiceDrafts[model] ?? form.voice),
    voiceDrafts
  };
}
