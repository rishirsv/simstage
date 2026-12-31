import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { recordedStep, resolveTap, stepScreen, targetAt, verifyStep } from "../src/capture-steps.js";
import { restoreComparison } from "../src/capture-comparison.js";
import type { CaptureState, DeviceSettings } from "../src/shared.js";

const sample = (name: string) => readFileSync(new URL(`./fixtures/${name}-hierarchy.txt`, import.meta.url), "utf8");
const capture = (hierarchy: string, snapshot = 1): CaptureState => ({
  hierarchy, snapshot, capturedAt: new Date().toISOString(), coordinateSpace: { width: 402, height: 874 },
  session: { id: "fixture", accessibilityEnabled: true, device: { id: "local", name: "Phone", kind: "simulator", available: true, runtime: "iOS", platform: "iOS", state: "Booted" } },
});
const home = sample("springboard");
const settings = sample("settings") + "\n";
const button = (name: string, x: number, y: number) => ` Button, {{${x}, ${y}}, {80, 36}}, label: '${name}'\n`;

test("a saved Settings tap re-resolves on a fresh boot and verifies the destination", () => {
  const before = stepScreen(capture(home));
  const after = stepScreen(capture(settings));
  const target = targetAt(before, { x: 340, y: 435 });
  const step = recordedStep(target, before, after, ["before", "after"]);
  const fresh = stepScreen(capture(button("Additional", 120, 10) + home, 8));
  const { action, snapshot } = resolveTap(step, fresh);
  assert.equal(snapshot, 8);
  assert.notEqual(action.element.ref, resolveTap(step, before).action.element.ref);
  assert.equal(fresh.controls.find(item => item.ref === action.element.ref)?.label, "Settings");
  assert.deepEqual(resolveTap(step, fresh, { x: 340, y: 435 }), { action, snapshot });
  assert.throws(() => resolveTap(step, fresh, { x: 150, y: 30 }), /target moved/);
  verifyStep(step, after);
  assert.throws(() => verifyStep(step, before), /Expected Settings/);
  assert.throws(() => resolveTap(step, after), /Expected/);
});

test("steps never guess at an ambiguous, obscured, or stale target", () => {
  const before = stepScreen(capture(settings));
  const target = targetAt(before, { x: 201, y: 406 });
  const step = { target, before: before.screen };
  const duplicate = button("General", 10, 20).replace("label:", "identifier: 'com.apple.settings.general', label:");
  assert.throws(() => resolveTap(step, stepScreen(capture(settings + duplicate))), /ambiguous/);
  assert.throws(() => resolveTap(step, stepScreen(capture(settings + button("Cover", 165, 390)))), /covers/);
  assert.throws(() => resolveTap(step, stepScreen(capture(settings.replaceAll("General", "General settings")))), /missing/);
  assert.throws(() => recordedStep(target, before, before, ["a", "b"]), /not saved/);
});

test("steps exclude text entry and secure screens before retaining screenshots", () => {
  const covered = stepScreen(capture(settings + " TextField, {{30, 380}, {100, 44}}\n"));
  assert.throws(() => targetAt(covered, { x: 50, y: 401 }), /covers/);
  for (const role of ["TextField", "SecureTextField", "SearchField"]) {
    const input = ` ${role}, {{30, 320}, {280, 44}}, value: example\n`;
    assert.throws(() => stepScreen(capture(settings + input)), /text entry/);
  }
});

test("recording and replay never tap a row through a switch or slider", () => {
  const row = "Application bundle identifier: dev.example\n Cell, {{16, 110}, {370, 50}}, label: 'Volume'\n";
  const before = stepScreen(capture(row + "  Switch, {{314, 120}, {50, 30}}, label: 'Mute', value: 0\n"));
  assert.throws(() => targetAt(before, { x: 340, y: 132 }), /covers/);
  const step = { before: before.screen, target: targetAt(before, { x: 50, y: 132 }) };
  assert.equal(resolveTap(step, before).action.element.ref, "e1");
  const changed = stepScreen(capture(row + "  Slider, {{126, 120}, {240, 30}}, label: 'Level', value: 50%\n", 2));
  assert.throws(() => resolveTap(step, changed), /covers/);
});

test("restoring an interrupted comparison leaves unedited and externally changed settings untouched", async () => {
  const current: DeviceSettings = { appearance: "dark", reduceMotion: true, textSize: "medium" };
  const changes: DeviceSettings[] = [];
  const skipped = await restoreComparison({
    original: { appearance: "light", reduceMotion: false, textSize: "small" },
    requested: { appearance: "dark", textSize: "large" },
  }, async patch => {
    if (patch) changes.push(patch);
    return { ...current, ...patch };
  });
  assert.deepEqual(changes, [{ appearance: "light" }]);
  assert.deepEqual(skipped, ["textSize"]);
});

test("restoration reports unavailable or unconfirmed values and never writes an unknown original", async () => {
  const missing = { original: {}, requested: { appearance: "dark" } } as const;
  await assert.rejects(restoreComparison(missing, async patch => {
    assert.equal(patch, undefined);
    return { appearance: "dark" };
  }), /could not be restored/);
  await assert.rejects(restoreComparison({ ...missing, original: { appearance: "light" } }, async () => ({ appearance: "dark" })), /could not be restored/);
});
