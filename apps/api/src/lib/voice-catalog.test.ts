import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isKnownVoice, isVoiceSupported, resolveCompatibleVoice } from "./voice-catalog.js";

test("the documented 38 Live voices are supported; Realtime keeps its 10 shared voices", () => {
  const shared = ["alloy", "ash", "ballad", "cedar", "coral", "echo", "marin", "sage", "shimmer", "verse"];
  const liveOnly = [
    "beacon", "bossa", "brise", "calandria", "cinder", "compas", "delta", "destello", "flitz", "gleam",
    "halo", "harema", "hornero", "juni", "luciernaga", "meridian", "nira", "noeul", "nuri", "pearl",
    "quartz", "ripple", "shida", "sillage", "stone", "tempo", "vesper", "willow"
  ];
  const catalog = JSON.parse(readFileSync(new URL("../../../../packages/voice-catalog.json", import.meta.url), "utf8")) as { voices: Array<{ id: string }> };
  assert.deepEqual(catalog.voices.map(({ id }) => id).sort(), [...shared, ...liveOnly].sort());
  for (const voice of [...shared, ...liveOnly]) {
    assert.equal(isKnownVoice(voice), true, voice);
    assert.equal(resolveCompatibleVoice("gpt-live-1.1", voice), voice);
    for (const model of ["gpt-realtime-mini", "gpt-realtime-2"]) {
      assert.equal(isVoiceSupported(model, voice), shared.includes(voice), `${model}: ${voice}`);
      assert.equal(resolveCompatibleVoice(model, voice), shared.includes(voice) ? voice : "marin");
    }
  }
  for (const invalid of ["", "Marin", "voice_custom_id", "constructor", "__proto__", "pearl "]) {
    assert.equal(isKnownVoice(invalid), false);
    assert.equal(isVoiceSupported("gpt-live-1.1", invalid), false);
  }
});
