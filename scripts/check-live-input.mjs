// Run on an isolated preview with Probe in portrait. No browser required.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { summarizeHierarchy } from "../src/elements.ts";
import { probeDevice } from "./probe-device.mjs";

const { values: { url, device } } = parseArgs({ options: { url: { type: "string" }, device: { type: "string" } } });
const { sessionId } = await probeDevice(url, device);

async function tool(name, args = {}) {
  const response = await fetch(url + "/api/tool", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(35_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, arguments: { ...args, sessionId } }),
  });
  assert.ok(response.ok, name + " returned HTTP " + response.status);
  const result = await response.json();
  if (result.isError) throw new Error(name + " failed: " + result.content[0].text);
  return result;
}

async function observe() {
  const { _meta: meta } = await tool("simulator_get_state", { screenshot: "never" });
  const { bundleId, coordinateSpace: bounds } = meta["sim-stage/data"];
  assert.equal(bundleId, "dev.simstage.Probe", "Launch Probe on the dedicated simulator");
  assert.ok(bounds.width < bounds.height, "Rotate Probe to portrait");
  const { elements } = summarizeHierarchy(meta["sim-stage/hierarchy"], bounds);
  const pad = elements.find(e => e.identifier === "probe.tile");
  const label = elements.find(e => e.identifier === "probe.status")?.label;
  assert.ok(pad && /^\d+$/.test(pad.value) && label?.startsWith("Taps " + pad.value + " · "), "Missing or inconsistent Probe counter");
  return { count: Number(pad.value), label, point: pad.point, bounds };
}

let current = await observe();
async function check(label, phase) {
  const expected = current.count + 1;
  const deadline = performance.now() + 3000;
  do {
    current = await observe();
    if (current.count === expected && current.label === `Taps ${expected} · ${phase}`) {
      console.log(label, current.label);
      return;
    }
  } while (current.count <= expected && performance.now() < deadline);
  assert.fail(`${label}: expected Taps ${expected} · ${phase}, saw ${current.label}`);
}

// Xcode can succeed while the simulator's legacy virtual digitizer is missing.
// Prime through the independent interaction session before the first live touch.
await tool("device_action", { action: { type: "tap", ...current.point }, screenshot: "never", settle: false });
await check("Xcode", "Tap");
for (const codec of ["hevc", "h264"]) {
  const { structuredContent: { streamId } } = await tool("device_stream", { codec, maxDimension: 640 });
  try {
    const deadline = performance.now() + 15_000;
    while (!(await tool("device_stream_read", { streamId }))._meta["sim-stage/video"].frames.length) {
      assert.ok(performance.now() < deadline, "Missing live video");
    }
    const x = current.point.x / current.bounds.width, y = current.point.y / current.bounds.height;
    const down = { type: "down", x, y, dt: 0 }, up = { type: "up", x, y, dt: 80 };
    let sequence = 0;
    async function input(...events) {
      const result = await tool("device_input", { streamId, sequence: ++sequence, events });
      assert.equal(result.structuredContent.delivered, events.length);
    }
    await input(down, up);
    await check(codec + " tap", "Tap");
    await input(down);
    await input({ type: "move", x: x + .08, y, dt: 45 }, { ...up, x: x + .08 });
    await check(codec + " drag", "Drag");
    const second = { x: x + .18, y };
    await input({ ...down, second }, { ...up, second });
    await check(codec + " pair", "2 touches");
  } finally {
    await tool("device_stream_stop", { streamId });
  }
}
