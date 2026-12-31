import { isEditable, summarizeHierarchy, type Rect, type ScreenElement } from "./elements.js";
import { elementAtPoint } from "./screen-mapping.js";
import type { CaptureState } from "./shared.js";

/** A saved tap contains no live ref, coordinates, typed text, or accessibility values. */
type Control = Pick<ScreenElement, "role" | "identifier" | "label">;
type Screen = { app: string; name?: string; page?: string };
export type Step = {
  target: Control;
  before: Screen;
  after: Screen;
  appeared?: Control;
  images: [string, string];
};
export type StepScreen = ReturnType<typeof stepScreen>;

const allowed = new Set(["Button", "Cell", "Icon", "Link", "Tab", "MenuItem", "ToolbarButton"]);
const contains = (area: Rect, { x, y }: { x: number; y: number }) =>
  x >= area.x && y >= area.y && x <= area.x + area.width && y <= area.y + area.height;
const same = (a: Control, b: Control) => a.role === b.role && a.label === b.label && a.identifier === b.identifier;
const control = ({ role, label, identifier }: Control): Control => ({ role, label, identifier });

export function stepScreen(capture?: CaptureState) {
  if (!capture?.hierarchy || capture.snapshot === undefined) throw new Error("Read the screen before recording steps.");
  const { elements, bundleId, appLabel } = summarizeHierarchy(capture.hierarchy, capture.coordinateSpace);
  if (!bundleId) throw new Error("The current app could not be identified.");
  // Do not save screens with a password, a keyboard, or an active text entry.
  if (/^\s*(SecureTextField|Keyboard|Key),/m.test(capture.hierarchy) ||
      elements.some(item => isEditable(item) && (item.focused || (item.value && item.value !== item.placeholder)))) {
    throw new Error("Steps stop on text entry screens.");
  }
  if (/^\s*(Alert|Sheet),/m.test(capture.hierarchy)) throw new Error("Dismiss the dialog before recording steps.");
  const navigation = elements.find(item => item.role === "NavigationBar");
  const fields = elements.filter(isEditable).map(item => item.frame);
  // A row can contain controls that accept input but cannot be replayed as taps.
  const blocked = elements.filter(item => item.role === "Switch" || item.role === "Toggle" || item.role === "Slider");
  return {
    snapshot: capture.snapshot,
    screen: { app: bundleId, name: appLabel || (bundleId === "com.apple.springboard" ? "Home Screen" : undefined), page: navigation?.identifier || navigation?.label },
    controls: elements.filter(item => allowed.has(item.role)),
    fields,
    blocked: [...fields, ...blocked.map(item => item.frame)],
  };
}

export function targetAt(current: StepScreen, location: { x: number; y: number } | { ref: string }) {
  if (!("ref" in location) && current.blocked.some(frame => contains(frame, location))) {
    throw new Error("Another control covers the tap target.");
  }
  const found = "ref" in location ? current.controls.find(item => item.ref === location.ref)
    : elementAtPoint(current.controls, location);
  if (!found?.label) throw new Error("Tap a labeled button, link, or app icon.");
  return control(found);
}

function checkScreen(expected: Screen, actual: Screen) {
  if (actual.app !== expected.app) {
    throw new Error(`Expected ${expected.name || "a different screen"}. Check the device before continuing.`);
  }
  if (actual.page !== expected.page) throw new Error("Return to the recorded page before continuing.");
}

/** Resolve against the fresh hierarchy only. Never fall back to substring matching or an old position. */
export function resolveTap({ before, target }: Pick<Step, "before" | "target">, current: StepScreen, point?: { x: number; y: number }) {
  checkScreen(before, current.screen);
  const matches = current.controls.filter(item => same(item, target));
  if (matches.length !== 1 || matches[0]!.disabled) throw new Error("The tap target is missing, disabled, or ambiguous.");
  // During navigation iOS can renumber unrelated rows. A direct tap remains
  // valid only if that same labeled control is still under the pointer.
  if (point && !same(targetAt(current, point), target)) throw new Error("The target moved. Check the screen and tap again.");
  const item = matches[0]!;
  if (current.controls.some(other => other !== item && contains(other.frame, item.point)) ||
      current.blocked.some(frame => contains(frame, item.point))) throw new Error("Another control covers the tap target.");
  return { action: { type: "tap", element: { ref: item.ref } }, snapshot: current.snapshot };
}

export function recordedStep(target: Control, before: StepScreen, after: StepScreen, images: [string, string]): Step {
  const changed = before.screen.app !== after.screen.app || before.screen.page !== after.screen.page;
  const appeared = !changed && after.controls.find(item => item.label && !before.controls.some(old => same(old, item)));
  if (!changed && !appeared) throw new Error("The tap did not reveal a new screen or control. It was not saved.");
  return { target, before: before.screen, after: after.screen, ...(appeared ? { appeared: control(appeared) } : {}), images };
}

export function verifyStep(step: Step, result: StepScreen) {
  checkScreen(step.after, result.screen);
  if (step.appeared && !result.controls.some(item => same(item, step.appeared!))) {
    throw new Error("The expected control did not appear.");
  }
}
