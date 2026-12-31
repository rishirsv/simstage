import assert from "node:assert/strict";
import test from "node:test";
import { actionSchema, type LiveInput } from "../src/shared.js";
import { StillGesture, ViewerInput, WheelDrag, wheelPixels } from "../src/viewer-input.js";

function signal() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test("a burst larger than one request delivers every click in order before typing", async () => {
  const first = signal();
  const requests: LiveInput[][] = [];
  const input = new ViewerInput(async events => {
    requests.push(events);
    if (requests.length === 1) await first.promise;
  }, error => assert.fail(String(error)), assert.fail, () => {});
  const clicks = Array.from({ length: 34 }, (_, i) => ({ x: i / 100, y: 0.1 }));
  for (const point of clicks) {
    input.push({ type: "down", ...point }, 0);
    input.push({ type: "up", ...point }, 0);
  }
  const readyToType = input.released();
  assert.equal(requests.length, 1);
  first.release();
  assert.ok(await readyToType);
  assert.ok(requests.every(batch => batch.length <= 64));
  assert.deepEqual(requests.flat(), clicks.flatMap(point => [
    { type: "down", ...point, dt: 0 }, { type: "up", ...point, dt: 0 },
  ]));
});

test("a stalled press is released without replaying stale input or disabling the next gesture", async () => {
  const stalled = signal(), interrupted = signal();
  const requests: Array<{ sequence: number; events: LiveInput[] }> = [];
  const errors: unknown[] = [];
  const input = new ViewerInput(async (events, sequence) => {
    requests.push({ sequence, events });
    if (requests.length === 1) await stalled.promise;
  }, error => errors.push(error), interrupted.release, () => {});
  input.push({ type: "down", x: 0, y: 0 }, 0);
  input.push({ type: "up", x: 0, y: 0 }, 20);
  input.push({ type: "home" }, 60);
  const readyToType = input.released();
  await interrupted.promise;
  assert.equal(await readyToType, false);
  assert.deepEqual(requests.flatMap(batch => batch.events.map(e => e.type)), ["down", "cancel"]);
  assert.ok(requests[1]!.sequence > requests[0]!.sequence);
  input.push({ type: "down", x: 1, y: 1 }, 500);
  input.push({ type: "up", x: 1, y: 1 }, 550);
  stalled.release();
  assert.ok(await input.released());
  assert.deepEqual(requests.slice(2).flatMap(batch => batch.events.map(e => e.type)), ["down", "up"]);
  assert.deepEqual(errors, []);
});

test("a trackpad burst drags at the cursor, supports Shift for horizontal movement and releases once", async () => {
  const rect = { left: 40, top: 80, width: 200, height: 400 } as DOMRect;
  const event = { clientX: 140, clientY: 180, deltaX: 0, deltaY: 7, deltaMode: 0 } as WheelEvent;
  const sent: { type: string; x: number; y: number }[] = [];
  const done = signal();
  const drag = new WheelDrag(rect, event, 1, (type, point) => sent.push({ type, ...point }), done.release);
  drag.add(wheelPixels(event, rect));
  assert.equal(sent.length, 0, "a small wheel delta must not become a tap");
  drag.add(wheelPixels(event, rect));
  drag.add(wheelPixels({ ...event, deltaY: 10, shiftKey: true }, rect));
  await done.promise;
  assert.deepEqual(sent[0], { type: "down", x: 0.5, y: 0.25 });
  assert.deepEqual(sent.at(-1), { type: "up", x: 0.45, y: 0.215 });
  assert.ok(sent.slice(1, -1).every(event => event.type === "move"));
});

const bounds = { width: 400, height: 800 };
const origin = { x: 40, y: 100 };
const event = (timeStamp: number, point = origin, modifiers = {}) =>
  ({ pointerId: 1, clientX: point.x, clientY: point.y, timeStamp, ...modifiers } as PointerEvent);

test("still gestures preserve holds, short taps and explicit double taps", () => {
  const tap = (ms: number, shiftKey = false) => new StillGesture(event(10, origin, { shiftKey }), origin, bounds)
    .finish(event(10 + ms), origin, true);
  assert.deepEqual(tap(880), { type: "tap", ...origin, duration: 0.88 });
  assert.deepEqual(tap(40), { type: "tap", ...origin });
  assert.deepEqual(tap(40, true), { type: "tap", ...origin, clickCount: 2 });
});

test("still paths retain direction changes and dwell time, or reject unsupported gestures", () => {
  const turn = { x: 110, y: 150 };
  const end = { x: 40, y: 200 };
  const curve = (paired: boolean, supportsPath: boolean) => {
    const gesture = new StillGesture(event(0, origin, { altKey: paired }), origin, bounds);
    gesture.record(event(100, turn), turn);
    return gesture.finish(event(1500, end), end, supportsPath);
  };
  const action = actionSchema.parse(curve(true, true));
  assert.equal(action.type, "path");
  assert.ok(action.points.some(p => p.x === turn.x && p.y === turn.y));
  assert.ok(action.points.every(p => p.second));
  assert.equal(action.points.reduce((sum, p) => sum + p.dt, 0), 1500);
  assert.throws(() => curve(false, false), /straight swipes/);
});
