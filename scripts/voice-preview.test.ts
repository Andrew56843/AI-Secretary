import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { voicePreviewUrl } from "../apps/web/src/lib/voice-preview";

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

test("all ten Live previews use the Live directory while mini and rollback retain existing samples", () => {
  const voices = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"] as const;
  for (const voice of voices) {
    assert.equal(voicePreviewUrl("gpt-live-1.1", voice), `/voice-previews/live-1.1/${voice}.mp3`);
    for (const model of ["gpt-realtime-mini", "gpt-realtime-2"] as const) {
      assert.equal(voicePreviewUrl(model, voice), `/voice-previews/${voice}.mp3`);
    }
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
      form, stopVoicePreview, setForm: (next: typeof form) => { updated = next; }
    });
    changeModel(after);
    assert.deepEqual(updated, { ...form, realtimeModel: after });
    assert.equal(pauses, before === after ? 0 : 1);
    assert.equal(voicePreviewRequestIdRef.current, before === after ? 7 : 8);
    assert.equal(previewingVoice, before === after ? "cedar" : null);
    if (before !== after) assert.equal(voicePreviewAudioRef.current, null);
  }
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
    await preview({ value: "marin" });
    assert.deepEqual(requested, [voicePreviewUrl(model, "marin")]);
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
  const formFromProfile = evaluate(pageExpression("formFromProfile"), { defaultForm });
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
