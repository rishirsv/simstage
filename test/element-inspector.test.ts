import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ElementInspector } from "../src/components/element-inspector.js";
import type { ScreenElement } from "../src/elements.js";
import type { ViewerState } from "../src/viewer-controller.js";

const noop = () => {};

function makeState(overrides: Partial<ViewerState> = {}, accessibilityEnabled = true): ViewerState {
  const device = { id: "SIM-1", name: "iPhone", kind: "simulator" as const, family: "phone" as const, platform: "iOS", runtime: "iOS 26.0", state: "Booted", available: true };
  const session = { id: "sess-1", device, accessibilityEnabled };
  return {
    hub: { devices: [device], sessions: [session], warnings: [] },
    session,
    capture: { session, capturedAt: "2026-12-31T08:00:00.000Z", settled: true, coordinateSpace: { width: 402, height: 874 }, snapshot: 1 },
    selectedDeviceId: device.id, initialized: true, busy: false, ended: false, liveEnabled: true, inputReady: true,
    refreshing: false, targetsReady: true, targetsMoving: false, connecting: false, videoRetrying: false, videoReady: true, liveInput: true,
    videoMessage: "", videoError: false, notice: "", noticeError: false, settings: {}, contextEnabled: false, attachmentStatus: "", attached: false,
    ...overrides,
  };
}

const sample: ScreenElement[] = [
  { ref: "e1", role: "Button", label: "General", identifier: "com.apple.settings.general", frame: { x: 16, y: 100, width: 370, height: 52 }, point: { x: 201, y: 126 } },
  { ref: "e2", role: "SearchField", label: "Search", placeholder: "Find settings", value: "Wi-Fi", frame: { x: 16, y: 200, width: 370, height: 36 }, point: { x: 201, y: 218 } },
];

const render = (props: Partial<ComponentProps<typeof ElementInspector>> = {}) => renderToStaticMarkup(createElement(ElementInspector, {
  state: makeState(), elements: sample, query: "", inspecting: false,
  onQuery: noop, onSelect: noop, onHover: noop, onInspect: noop, mappingReady: true, ...props,
}));

test("ElementInspector filters across ref, label, identifier, role, value, and placeholder without cross-field matches", () => {
  for (const [query, expectedRef] of [
    ["e1", "e1"],
    ["  GEN ", "e1"],
    ["settings.general", "e1"],
    ["searchfield", "e2"],
    ["wi-fi", "e2"],
    ["find settings", "e2"],
  ] as const) {
    const html = render({ query });
    assert.ok(html.includes(`data-element-ref="${expectedRef}"`), `expected ${expectedRef} for query ${query}`);
    assert.ok(html.includes("1 element"), `expected 1 element for query ${query}`);
  }
  assert.ok(render({ query: "generalcom.apple" }).includes("No matching elements"));
  const fresh: ScreenElement[] = [{ ref: "e1", role: "Button", label: "Display", frame: { x: 0, y: 0, width: 100, height: 40 }, point: { x: 50, y: 20 } }];
  assert.ok(render({ elements: fresh, query: "display" }).includes('data-element-ref="e1"'));
  assert.ok(render({ elements: fresh, query: "general" }).includes("No matching elements"));
});

test("ElementInspector reflects selection, disabled accessibility, paused state, and input readiness", () => {
  const selectedHtml = render({ selected: sample[0] });
  assert.ok(selectedHtml.includes('data-element-ref="e1" aria-pressed="true"'));
  assert.ok(selectedHtml.includes('id="tap-element"') && !/id="tap-element"[^>]*disabled/.test(selectedHtml));
  const notReadyHtml = render({ selected: sample[0], state: makeState({ inputReady: false }) });
  assert.ok(/id="tap-element"[^>]*disabled/.test(notReadyHtml));
  assert.ok(render({ state: makeState({}, false) }).includes("The agent sees screenshots only."));
  assert.ok(render({ mappingReady: false, state: makeState({ liveEnabled: false }) }).includes("Paused"));
});
