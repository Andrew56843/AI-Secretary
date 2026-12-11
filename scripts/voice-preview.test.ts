import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { voicePreviewUrl } from "../apps/web/src/lib/voice-preview";
import { commonVoiceOptions, isRecommendedRussianVoice, liveOnlyVoiceOptions, supportsVoice, switchVoiceModel, voiceDescription, voiceForModel, voiceOptionsForModel } from "../apps/web/src/lib/voice-catalog";
import russianVoiceRecommendations from "../apps/web/src/lib/russian-voice-recommendations.json";
import type { RealtimeModel } from "../apps/web/src/types";

const page = ts.createSourceFile("DashboardPage.tsx", readFileSync(new URL("../apps/web/src/pages/DashboardPage.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function pageExpression(name: string, declaration = true) {
  let expression: string | undefined;
  function visit(node: ts.Node) {
    if (declaration && ts.isFunctionDeclaration(node) && node.name?.text === name) expression = node.getText(page);
    if (!declaration && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) expression = node.initializer?.getText(page);
    ts.forEachChild(node, visit);
  }
  visit(page);
  assert.ok(expression, `${name} was not found`);
  return expression;
}

function evaluate(expression: string, bindings: Record<string, unknown> = {}) {
  const javascript = ts.transpileModule(`return (${expression})`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  return new Function(...Object.keys(bindings), javascript)(...Object.values(bindings));
}

test("all 38 Live previews use the Live directory while mini and rollback keep the ten compatible voices", () => {
  const voiceIds = (model: RealtimeModel) => voiceOptionsForModel(model).map((voice) => voice.id);
  const commonIds = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"];
  assert.deepEqual(commonVoiceOptions.map((voice) => voice.id), commonIds);
  assert.equal(liveOnlyVoiceOptions.length, 28);
  assert.equal(new Set(voiceIds("gpt-live-1.1")).size, 38);
  assert.deepEqual(voiceIds("gpt-realtime-mini"), commonIds);
  assert.deepEqual(voiceIds("gpt-realtime-2"), commonIds);

  for (const voice of voiceOptionsForModel("gpt-live-1.1")) {
    assert.equal(voicePreviewUrl("gpt-live-1.1", voice.id), `/voice-previews/live-1.1/${voice.id}.mp3?v=2`);
    for (const model of ["gpt-realtime-mini", "gpt-realtime-2"] as const) {
      assert.equal(voicePreviewUrl(model, voice.id), voice.liveOnly ? null : `/voice-previews/${voice.id}.mp3?v=2`);
    }
  }
  assert.equal(voicePreviewUrl("gpt-live-1.1", "../unknown"), null);
});

test("the Russian voice picker describes the timbre, not the source language, of additional voices", () => {
  for (const voice of liveOnlyVoiceOptions) {
    assert.match(voiceDescription(voice), /^(Мужской|Женский|Нейтральный) тембр$/);
    assert.notEqual(voiceDescription(voice), voice.description);
  }
  for (const voice of commonVoiceOptions) assert.equal(voiceDescription(voice), voice.description);
});

test("only audited additional Live voices are recommended for the Russian sample", () => {
  const marked = liveOnlyVoiceOptions.filter(isRecommendedRussianVoice).map((voice) => voice.id).sort();
  assert.deepEqual(marked, [...russianVoiceRecommendations.voices].sort());
  assert.ok(marked.length > 0 && marked.length < liveOnlyVoiceOptions.length);
  for (const model of ["gpt-realtime-mini", "gpt-realtime-2"] as const) {
    assert.equal(voiceOptionsForModel(model).some(isRecommendedRussianVoice), false);
  }
});

test("changing the actual model handler stops and invalidates preview playback without changing the voice", () => {
  for (const [before, after] of [["gpt-live-1.1", "gpt-realtime-mini"], ["gpt-realtime-mini", "gpt-live-1.1"], ["gpt-live-1.1", "gpt-realtime-2"], ["gpt-live-1.1", "gpt-live-1.1"]]) {
    const form = Object.freeze({ realtimeModel: before, voice: "cedar", prompt: "Keep the scenario" });
    let updated = form;
    let pauses = 0;
    let previewingVoice: string | null = "cedar";
    const voicePreviewAudioRef = { current: { pause: () => { pauses += 1; } } as { pause: () => void } | null };
    const voicePreviewRequestIdRef = { current: 7 };
    const stopVoicePreview = evaluate(pageExpression("stopVoicePreview"), {
      voicePreviewAudioRef, voicePreviewRequestIdRef,
      setPreviewingVoice: (voice: string | null) => { previewingVoice = voice; }
    });
    const changeModel = evaluate(pageExpression("handleModelChange"), {
      form, stopVoicePreview, switchVoiceModel, setForm: (next: typeof form) => { updated = next; }
    });
    changeModel(after);
    assert.equal(updated.realtimeModel, after);
    assert.equal(updated.voice, form.voice);
    assert.equal(updated.prompt, form.prompt);
    assert.equal(pauses, before === after ? 0 : 1);
    assert.equal(voicePreviewRequestIdRef.current, before === after ? 7 : 8);
    assert.equal(previewingVoice, before === after ? "cedar" : null);
    if (before !== after) assert.equal(voicePreviewAudioRef.current, null);
  }
});

test("switching away from a Live-only voice picks a valid voice and restores the Live draft on return", () => {
  for (const model of ["gpt-realtime-mini", "gpt-realtime-2"] as const) {
    const live = { realtimeModel: "gpt-live-1.1" as const, voice: "halo", maxDialogSeconds: 90, greetingText: "Hello." };
    const other = switchVoiceModel(live, model);
    assert.equal(other.voice, "marin");
    assert.equal(other.greetingText, live.greetingText);
    assert.equal(other.maxDialogSeconds, live.maxDialogSeconds);
    const back = switchVoiceModel({ ...other, voice: "cedar" }, "gpt-live-1.1");
    assert.equal(back.voice, "halo");
    assert.equal(switchVoiceModel(back, model).voice, "cedar");
  }
});

test("the voice handler refuses a Live-only selection in Mini", () => {
  let changed = false;
  const changeVoice = evaluate(pageExpression("handleVoiceChange"), {
    form: { realtimeModel: "gpt-realtime-mini", voice: "marin" }, supportsVoice,
    stopVoicePreview: () => { throw new Error("No playback should be stopped"); },
    setForm: () => { changed = true; }
  });
  changeVoice("halo");
  assert.equal(changed, false);
});

test("the preview handler requests the sample for the effective form model", async () => {
  for (const model of ["gpt-live-1.1", "gpt-realtime-mini", "gpt-realtime-2"] as const) {
    const requested: string[] = [];
    const voicePreviewRequestIdRef = { current: 0 };
    const preview = evaluate(pageExpression("handleVoicePreview"), {
      form: { realtimeModel: model }, previewingVoice: null, voicePreviewUrl,
      voicePreviewRequestIdRef, voicePreviewAudioRef: { current: null },
      stopVoicePreview: () => { voicePreviewRequestIdRef.current += 1; },
      setPreviewingVoice: () => {}, setError: () => {}, setNotice: () => {},
      Audio: class {
        constructor(url: string) { requested.push(url); }
        async play() {}
      }
    });
    await preview({ id: "marin" });
    assert.deepEqual(requested, [voicePreviewUrl(model, "marin")]);
    await preview({ id: "halo" });
    assert.deepEqual(requested, [voicePreviewUrl(model, "marin"), ...(model === "gpt-live-1.1" ? [voicePreviewUrl(model, "halo")] : [])]);
  }
});

test("the picker and rate table expose exactly mini plus the configured primary with unchanged prices", () => {
  const REALTIME_MODEL_OPTIONS = evaluate(pageExpression("REALTIME_MODEL_OPTIONS", false));
  for (const primaryRealtimeModel of ["gpt-live-1.1", "gpt-realtime-2"]) {
    const options = evaluate(pageExpression("realtimeModelOptions", false), { REALTIME_MODEL_OPTIONS, primaryRealtimeModel });
    assert.deepEqual(options.map((option: { value: string }) => option.value), ["gpt-realtime-mini", primaryRealtimeModel]);
    assert.deepEqual(options.map((option: { inboundRateRubPerMinute: number; outboundRateRubPerMinute: number }) => [option.inboundRateRubPerMinute, option.outboundRateRubPerMinute]), [[5, 7], [10, 12]]);
  }
});

test("empty forms and unsaved comparison use Live by default and respect configuration rollback", () => {
  const defaultForm = evaluate(pageExpression("defaultForm"), { MODE_LABEL: { inbound: "Inbound", outbound: "Outbound" } });
  const formFromProfile = evaluate(pageExpression("formFromProfile"), { defaultForm, voiceForModel });
  const comparableProfileForm = evaluate(pageExpression("comparableProfileForm"));
  const hasSavedScenarioChanges = evaluate(pageExpression("hasSavedScenarioChanges"), { formFromProfile, comparableProfileForm });
  assert.equal(defaultForm("inbound").realtimeModel, "gpt-live-1.1");
  for (const primary of ["gpt-live-1.1", "gpt-realtime-2"]) {
    for (const mode of ["inbound", "outbound"]) {
      const form = formFromProfile(null, mode, primary);
      assert.equal(form.realtimeModel, primary);
      assert.equal(form.voice, "alloy");
      assert.equal(form.maxDialogSeconds, mode === "inbound" ? 120 : 90);
      assert.equal(hasSavedScenarioChanges(form, null, mode, primary), false);
    }
  }
});

test("a stale save response does not replace a newer model or voice draft", async () => {
  const form = { realtimeModel: "gpt-live-1.1", voice: "halo" };
  const nextForm = switchVoiceModel(form as { realtimeModel: RealtimeModel; voice: string }, "gpt-realtime-mini");
  let current: unknown = form;
  let resolveSave: (result: unknown) => void = () => { throw new Error("Save has not started"); };
  const saveProfile = () => new Promise((resolve) => { resolveSave = resolve; });
  const save = evaluate(pageExpression("handleSaveProfile"), {
    form, supportsVoice, saveProfile, saving: false, token: "test", activeMode: "inbound", primaryRealtimeModel: "gpt-live-1.1",
    setForm: (update: (value: unknown) => unknown) => { current = update(current); },
    formFromProfile: () => { throw new Error("A stale response must not replace the draft"); },
    setError: (error: unknown) => { assert.equal(error, null); },
    setNotice: () => {}, setProfiles: () => {}, setPrimaryRealtimeModel: () => {}, setSaving: () => {}
  });
  const pending = save({ preventDefault() {} });
  current = nextForm;
  resolveSave({ profile: form });
  await pending;
  assert.equal(current, nextForm);
});
