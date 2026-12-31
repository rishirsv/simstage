import type { DeviceAction, LiveInput } from "./shared.js";

export type Point = { x: number; y: number };
type Touch = Exclude<LiveInput, { type: "home" }>;
type Pending = { event: LiveInput; at: number };
const MAX_BATCH = 64;
// Allow a 150 ms host delay and up to 50 ms of native pacing
// while still cancelling a delayed release before a tap becomes a hold.
const MAX_WAIT_MS = 240;

/**
 * A queue belongs to a single stream. Normal batches are acknowledged in
 * order. Only an emergency cancel supersedes an outstanding request. Its
 * higher sequence tells the helper to discard late arrivals from that stream.
 */
export class ViewerInput {
  private pending: Pending[] = [];
  private sequence = 0;
  private flight?: number;
  private contact?: Touch;
  private timer?: ReturnType<typeof setTimeout>;
  private lastAt?: number;
  private aborting = false;
  private waiting: Array<(success: boolean) => void> = [];

  constructor(
    private readonly send: (events: LiveInput[], sequence: number) => Promise<unknown>,
    private readonly failed: (error: unknown) => void,
    private readonly interrupted: () => void,
    private readonly settled: () => void,
  ) {}

  get busy() { return this.flight !== undefined || this.pending.length > 0; }

  /** A keystroke immediately following a tap belongs to its new field. */
  released() {
    if (!this.busy && !this.contact) return Promise.resolve(true);
    return new Promise<boolean>(resolve => this.waiting.push(resolve));
  }

  push(input: Omit<Touch, "dt"> | { type: "home" }, time: number) {
    // Check here too: coalesced samples can arrive before the watchdog runs.
    const now = performance.now();
    if (this.pending.length && now - this.pending[0]!.at > MAX_WAIT_MS) { this.expire(); return; }
    const dt = this.lastAt === undefined ? 0 : Math.round(Math.min(1000, Math.max(0, time - this.lastAt)));
    this.lastAt = time;
    this.pending.push({ event: { ...input, dt }, at: now });
    if (this.flight === undefined) this.flush();
    else if (this.pending.length === 1) this.watch();
  }

  cancel() {
    for (const resolve of this.waiting.splice(0)) resolve(false);
    this.pending.length = 0;
    this.lastAt = undefined;
    if (this.aborting) return;
    this.flight = undefined;
    clearTimeout(this.timer);
    if (this.contact) {
      const cancel: Touch = { ...this.contact, type: "cancel", dt: 0 };
      this.contact = undefined;
      void this.deliver([cancel], true);
    }
  }

  dispose() {
    this.cancel();
    // The stream is being closed too. Ignore any late completion.
    this.flight = undefined;
    clearTimeout(this.timer);
  }

  private watch() {
    clearTimeout(this.timer);
    if (this.pending.length) {
      const age = performance.now() - this.pending[0]!.at;
      this.timer = setTimeout(() => this.expire(), Math.max(0, MAX_WAIT_MS - age));
    } else {
      this.timer = setTimeout(() => this.fail(new Error("The simulator did not confirm input.")), 3000);
    }
  }

  private expire() {
    if (this.aborting) return this.fail(new Error("The simulator did not release the previous gesture."));
    this.cancel();
    this.interrupted();
  }

  private fail(error: unknown) {
    this.aborting = false;
    this.cancel();
    this.failed(error);
  }

  private flush() {
    if (!this.pending.length) return;
    if (performance.now() - this.pending[0]!.at > MAX_WAIT_MS) { this.expire(); return; }
    const events = this.pending.splice(0, MAX_BATCH).map(entry => entry.event);
    for (const event of events) if (event.type !== "home") this.contact = event;
    void this.deliver(events, false);
  }

  private async deliver(events: LiveInput[], aborting: boolean) {
    const id = this.flight = ++this.sequence;
    this.aborting = aborting;
    this.watch();
    try {
      await this.send(events, id);
    } catch (error) {
      if (this.flight === id) this.fail(error);
      return;
    }
    if (this.flight !== id) return;
    this.flight = undefined;
    this.aborting = false;
    clearTimeout(this.timer);
    if (this.contact?.type === "up" || this.contact?.type === "cancel") this.contact = undefined;
    if (this.pending.length) this.flush();
    else if (!this.contact) {
      for (const resolve of this.waiting.splice(0)) resolve(true);
      this.settled();
    }
  }
}

const fraction = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;

export function normalizedPoint(event: MouseEvent, rect: DOMRect): Point {
  return { x: fraction((event.clientX - rect.left) / rect.width), y: fraction((event.clientY - rect.top) / rect.height) };
}

/** Option starts a pair local to the cursor, so pinching also works in
 * small embedded views. Shift-Option pans instead of changing the span. */
export function pairedTouch(point: Point, origin: Point, parallel: boolean) {
  const offset = origin.x >= 0.5 ? -0.24 : 0.24;
  return parallel
    ? { x: fraction(point.x + offset), y: point.y }
    : { x: fraction(2 * origin.x + offset - point.x), y: fraction(2 * origin.y - point.y) };
}

export function wheelPixels(event: WheelEvent, rect: DOMRect) {
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height * 0.8 : 1;
  return event.shiftKey && !event.deltaX
    ? { x: event.deltaY * scale, y: 0 }
    : { x: event.deltaX * scale, y: event.deltaY * scale };
}

/** A burst of wheel deltas becomes a continuous finger drag at the cursor.
 * A small dead zone avoids sending accidental taps from subpixel momentum. */
export class WheelDrag {
  private readonly origin: Point;
  private at: Point;
  private goal: Point;
  private down = false;
  private stopped = false;
  private advance?: ReturnType<typeof setTimeout>;
  private release?: ReturnType<typeof setTimeout>;

  constructor(private readonly rect: DOMRect, event: WheelEvent, private readonly pointsPerPixel: number, private readonly send: (type: "down" | "move" | "up", point: Point) => void, private readonly finish: () => void) {
    this.origin = this.at = this.goal = normalizedPoint(event, rect);
  }

  add(delta: Point) {
    const goal = { x: fraction(this.goal.x - delta.x / this.rect.width), y: fraction(this.goal.y - delta.y / this.rect.height) };
    // Continued trackpad momentum against the edge must not turn a scroll
    // into a stationary long press or defer handing control back indefinitely.
    if (this.release !== undefined && goal.x === this.goal.x && goal.y === this.goal.y) return;
    this.goal = goal;
    clearTimeout(this.release);
    if (this.advance === undefined) this.step();
  }

  private step() {
    this.advance = undefined;
    const dx = this.goal.x - this.at.x, dy = this.goal.y - this.at.y;
    const distance = Math.hypot(dx * this.rect.width, dy * this.rect.height) * this.pointsPerPixel;
    // UIKit can consume the entire first move recognizing a pan. Cross the
    // threshold in logical points, then let the scroll view track the drag.
    const first = !this.down;
    if (this.down || distance >= 14) {
      if (!this.down) { this.down = true; this.send("down", this.origin); }
      if (this.stopped) return;
      // Spread a mouse-wheel notch over several frames, but follow small
      // precision-trackpad deltas directly, including their native momentum.
      const fractionOfStep = Math.min(1, (first ? 16 : 32) / distance);
      this.at = { x: this.at.x + dx * fractionOfStep, y: this.at.y + dy * fractionOfStep };
      this.send("move", this.at);
      if (this.stopped) return;
      // Wheel events are dispatched just before rAF. An rAF here can put
      // two moves at the same timestamp and lose a page turn in UIKit.
      if (fractionOfStep < 1) { this.advance = setTimeout(() => this.step(), 1000 / 60); return; }
    }
    this.release = setTimeout(() => this.stop(true), 80);
  }

  stop(release: boolean) {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.advance);
    clearTimeout(this.release);
    if (release && this.down) this.send("up", this.at);
    this.finish();
  }
}

type PathPoints = Extract<DeviceAction, { type: "path" }>["points"];

export function movedPastTap(down: PointerEvent, event: PointerEvent) {
  return Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) >= 8;
}

/** Still mode records the actual gesture for the simulator's timed path API.
 * Coordinates are logical points. Sample at 50 Hz to fit five seconds in the
 * 256-point action, and hold the last position across long dwell intervals. */
export class StillGesture {
  readonly id: number;
  readonly origin: Point;
  private readonly points: PathPoints = [];
  private elapsed = 0;
  private moved = false;

  constructor(private readonly down: PointerEvent, origin: Point, readonly bounds: { width: number; height: number },
    readonly target?: { kind: "inspect" | "step"; snapshot: number }) {
    this.id = down.pointerId;
    this.origin = origin;
    this.record(down, origin, true);
  }

  record(event: PointerEvent, point: Point, final = false) {
    const elapsed = Math.max(0, Math.round(event.timeStamp - this.down.timeStamp));
    if (movedPastTap(this.down, event)) this.moved = true;
    if (this.target || elapsed > 5000 || !final && elapsed - this.elapsed < 20) return;
    const { width, height } = this.bounds;
    const second = this.down.altKey ? pairedTouch({ x: point.x / width, y: point.y / height }, { x: this.origin.x / width, y: this.origin.y / height }, this.down.shiftKey) : undefined;
    let dt = elapsed - this.elapsed;
    while (dt > 1000) {
      this.points.push({ ...this.points.at(-1)!, dt: 1000 });
      dt -= 1000;
    }
    this.points.push({ ...point, dt, ...(second && { second: { x: Math.min(width - 1, second.x * width), y: Math.min(height - 1, second.y * height) } }) });
    this.elapsed = elapsed;
  }

  finish(event: PointerEvent, point: Point, supportsPath: boolean): DeviceAction | undefined {
    this.record(event, point, true);
    if (this.target) {
      if (this.target.kind === "step" && (this.moved || event.timeStamp - this.down.timeStamp >= 350)) {
        throw new Error("Only single taps are available while recording steps.");
      }
      return;
    }
    if (event.timeStamp - this.down.timeStamp > 5000) throw new Error("Use a gesture of five seconds or less in this view.");
    if (!this.moved && !this.down.altKey) {
      const extra = this.elapsed >= 350 ? { duration: this.elapsed / 1000 } : this.down.shiftKey ? { clickCount: 2 as const } : {};
      return { type: "tap", ...this.origin, ...extra };
    }
    if (supportsPath) return { type: "path", points: this.points };
    const dx = point.x - this.origin.x, dy = point.y - this.origin.y;
    const distance = Math.hypot(dx, dy);
    if (this.down.altKey || !distance || this.points.some(p => Math.hypot(p.x - this.origin.x, p.y - this.origin.y) +
      Math.hypot(p.x - point.x, p.y - point.y) > distance + 8)) {
      throw new Error("This input mode supports only straight swipes. Restore live input for this gesture.");
    }
    return { type: "swipe", ...this.origin, toX: point.x, toY: point.y, duration: Math.max(0.1, this.elapsed / 1000) };
  }

  get isTap() { return !this.moved; }
}
