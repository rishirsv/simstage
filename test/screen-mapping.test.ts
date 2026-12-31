import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useViewport } from "../src/components/viewport.js";
import { getSnapshot } from "../src/viewer-controller.js";
import { screenToDevicePoint, screenElementRect, elementAtPoint, physicalScale } from "../src/screen-mapping.js";
import type { ScreenElement } from "../src/elements.js";

test("the fitted viewport keeps the corners of 16:9 phones visible in either orientation", () => {
  const device = { id: "sim", name: "Renamed phone", kind: "simulator", family: "phone", platform: "iOS", runtime: "iOS 27", state: "Booted", available: true } as const;
  const session = { id: "view", device, accessibilityEnabled: true };
  function Frame(videoDimensions: { width: number; height: number }) {
    const { style } = useViewport({ ...getSnapshot(), session, videoDimensions });
    return createElement("div", { style });
  }
  const render = (width: number, height: number) => renderToStaticMarkup(createElement(Frame, { width, height }));
  assert.match(render(750, 1334), /--screen-radius:0px/);
  assert.match(render(640, 360), /--screen-radius:0px/);
  assert.doesNotMatch(render(1206, 2622), /--screen-radius:0px/);
});

test("Physical size identifies equal-resolution displays despite a menu bar and negative origin", () => {
  const screen = { width: 1440, height: 900, dpr: 2 };
  const displays = [
    { x: 0, y: 0, width: 1440, height: 900, pixelsPerPoint: 1.5 },
    { x: -1440, y: -100, width: 1440, height: 900, pixelsPerPoint: 2.5 },
  ];
  assert.equal(physicalScale(displays, { ...screen, availLeft: -1440, availTop: -76 }), 1.25);
  assert.throws(() => physicalScale(displays, screen), /identify/);
  assert.equal(physicalScale([displays[0]], screen), 0.75);
  assert.throws(() => physicalScale([displays[0]], { ...screen, availLeft: -1440, availTop: -76 }), /identify/);
  assert.throws(() => physicalScale([{ ...displays[0], pixelsPerPoint: 0 }], screen), /physical size/);
});

test("landscape input maps independently along both axes and clamps a drag outside the screen", () => {
  const screen = { left: 20, top: 40, width: 478, height: 220 };
  assert.deepEqual(screenToDevicePoint({ x: 259, y: 150 }, screen, { width: 956, height: 440 }), { x: 478, y: 220 });
  assert.deepEqual(screenToDevicePoint({ x: -10, y: 300 }, screen, { width: 956, height: 440 }), { x: 0, y: 439 });
  assert.equal(screenToDevicePoint({ x: 0, y: 0 }, { ...screen, width: 0 }, { width: 956, height: 440 }), undefined);
});

test("element highlights clip to visible screen bounds without changing scale", () => {
  assert.deepEqual(screenElementRect({ x: -10, y: 80, width: 30, height: 40 }, { width: 100, height: 100 }), { x: 0, y: 80, width: 20, height: 20 });
  assert.equal(screenElementRect({ x: 110, y: 0, width: 30, height: 40 }, { width: 100, height: 100 }), undefined);
});

test("Inspect selects the nested control rather than its surrounding cell", () => {
  const cell: ScreenElement = { ref: "e1", role: "Cell", label: "General", frame: { x: 10, y: 200, width: 400, height: 60 }, point: { x: 210, y: 230 } };
  const control: ScreenElement = { ref: "e2", role: "Button", label: "Info", frame: { x: 350, y: 210, width: 40, height: 40 }, point: { x: 370, y: 230 } };
  assert.equal(elementAtPoint([cell, control], { x: 370, y: 230 })?.ref, "e2");
  assert.equal(elementAtPoint([cell, control], { x: 100, y: 230 })?.ref, "e1");
  assert.equal(elementAtPoint([cell, control], { x: 0, y: 0 }), undefined);
});
