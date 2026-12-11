import { readFileSync } from "node:fs";
import { z } from "zod";

const catalogSchema = z.object({
  voices: z.array(z.object({ id: z.string().regex(/^[a-z]+$/), liveOnly: z.boolean() })).min(1),
  fallbackVoice: z.string()
});
const catalog = catalogSchema.parse(JSON.parse(readFileSync(
  new URL("../../../../packages/voice-catalog.json", import.meta.url), "utf8"
)));
const voices = new Map(catalog.voices.map((voice) => [voice.id, voice]));

if (voices.size !== catalog.voices.length || voices.get(catalog.fallbackVoice)?.liveOnly !== false) {
  throw new Error("Invalid voice catalog");
}

export function isKnownVoice(voice: string) {
  return voices.has(voice);
}

export function isVoiceSupported(model: string, voice: string) {
  const entry = voices.get(voice);
  return !!entry && (model === "gpt-live-1.1" || !entry.liveOnly);
}

export function resolveCompatibleVoice(model: string, voice: string) {
  return isVoiceSupported(model, voice) ? voice : catalog.fallbackVoice;
}
