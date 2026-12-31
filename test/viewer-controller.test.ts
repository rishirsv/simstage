import assert from "node:assert/strict";
import test from "node:test";
import { App } from "@modelcontextprotocol/ext-apps";
import type { CaptureState, Session } from "../src/shared.js";

class ViewerNode extends EventTarget {
  hidden = true;
  width = 0;
  height = 0;
  src = "";
  alt = "";
  clientWidth = 0;
  clientHeight = 0;
  parentElement: ViewerNode | null = null;
  rect = { left: 0, top: 0, width: 0, height: 0 };
  captured = new Set<number>();
  style = { left: "", top: "", colorScheme: "", setProperty() {} };
  setAttribute() {}
  removeAttribute(name: string) { if (name === "src") this.src = ""; }
  getContext() { return { drawImage() {} }; }
  getBoundingClientRect() { return this.rect; }
  setPointerCapture(id: number) { this.captured.add(id); }
  hasPointerCapture(id: number) { return this.captured.has(id); }
  releasePointerCapture(id: number) { this.captured.delete(id); }
}

test("viewer opening never joins another server; sharing is explicit and manual disconnect stays disconnected", async () => {
  const document = Object.assign(new EventTarget(), { hidden: false, documentElement: new ViewerNode() });
  const window = Object.assign(new EventTarget(), { __SIM_STAGE_PREVIEW__: true, location: { search: "" } });
  const [root, screen, canvas, frame, gesture] = Array.from({ length: 5 }, () => new ViewerNode());
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  let ownSession = false;
  const disposable = { ...current.device, id: "booting", name: "Temporary iPhone", createdByHub: true, ownedByInstance: true };
  let devices = [current.device, disposable];
  const replacements = {
    window, document,
    matchMedia: () => ({ matches: false }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 0, clearTimeout() {},
    fetch: async (_url: string, init: RequestInit) => {
      const input = JSON.parse(init.body as string) as { name: string; arguments: Record<string, unknown> };
      calls.push(input);
      let result: unknown;
      if (input.name === "sim_stage_status") result = { content: [], structuredContent: { devices, sessions: ownSession ? [current] : [], warnings: [], elsewhere: [{ deviceId: current.device.id, deviceName: current.device.name, holders: 1 }], focus: { deviceId: current.device.id, deviceName: current.device.name, at: "2000-01-01T00:00:00.000Z" } } };
      else if (input.name === "device_connect") {
        if (input.arguments.deviceId === "booting") return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
        if (!input.arguments.share) result = { isError: true, content: [{ type: "text", text: "Device in use" }], _meta: { errorCode: "DEVICE_BUSY", deviceId: current.device.id, choices: ["share-control"] } };
        else { ownSession = true; result = { ...captured("shared"), structuredContent: { ...current, origin: "sim-stage", observation: captured("").structuredContent } }; }
      } else if (input.name === "simulator_delete") {
        devices = devices.filter(device => device.id !== input.arguments.deviceId);
        result = { content: [], structuredContent: { deleted: true, deviceId: input.arguments.deviceId } };
      } else if (input.name === "device_disconnect") result = { content: [], structuredContent: { disconnected: true } };
      else if (input.name === "device_capture") result = captured("capture");
      else result = { content: [] };
      return { ok: true, async json() { return result; } };
    },
  };
  const previous = Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  let dispose: (() => void) | undefined;
  try {
    const viewer = await import(new URL(`../src/viewer-controller.ts?ownership=${Date.now()}`, import.meta.url).href);
    const attached = viewer.initializeViewer({ root, screen, canvas, frame, gesture });
    dispose = attached.dispose;
    await attached.ready;
    assert.equal(viewer.getSnapshot().session, undefined);
    assert.equal(calls.some(call => call.name === "device_connect"), false);
    await viewer.connectDevice(current.device.id);
    assert.equal(viewer.getSnapshot().busyDevice?.deviceId, current.device.id);
    assert.equal(viewer.getSnapshot().session, undefined);
    await viewer.connectDevice(current.device.id, true);
    assert.equal(viewer.getSnapshot().session?.id, current.id);
    assert.equal(viewer.getSnapshot().busyDevice, undefined);
    const switching = viewer.connectDevice("booting");
    assert.equal(viewer.getSnapshot().inputReady, false);
    viewer.cancelConnection();
    assert.equal(await switching, false);
    assert.equal(viewer.getSnapshot().session?.id, current.id);
    assert.equal(viewer.getSnapshot().inputReady, true);
    assert.equal(viewer.getSnapshot().noticeError, false, "cancelling a device switch isn't a connection failure");
    assert.equal(await viewer.deleteSimulator(current.device), false);
    assert.equal(await viewer.deleteSimulator({ ...disposable, name: "Old name" }), false);
    const removing = viewer.deleteSimulator(disposable);
    assert.equal(await viewer.deleteSimulator(disposable), false, "ignore a second submission");
    assert.equal(await removing, true);
    assert.deepEqual(calls.filter(call => call.name === "simulator_delete").map(call => call.arguments), [{ deviceId: "booting", requireDisconnected: true }]);
    assert.deepEqual(viewer.getSnapshot().hub.devices, [current.device]);
    assert.equal(viewer.getSnapshot().session?.id, current.id, "removing the cancelled fixture leaves this session intact");
    await viewer.toggleConnection();
    await viewer.scanDevices();
    assert.equal(viewer.getSnapshot().session, undefined, "a remaining local session and stale focus cannot undo Disconnect");
    assert.deepEqual(calls.filter(call => call.name === "device_connect").map(call => call.arguments), [{ deviceId: current.device.id }, { deviceId: current.device.id, share: true }, { deviceId: "booting" }]);
  } finally {
    dispose?.();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  }
});

class ViewerDecoder {
  state: CodecState = "unconfigured";
  decodeQueueSize = 0;
  chunks: Array<{ init: EncodedVideoChunkInit }> = [];
  constructor(readonly callbacks: VideoDecoderInit) {}
  configure() { this.state = "configured"; }
  reset() { this.state = "unconfigured"; }
  decode(chunk: { init: EncodedVideoChunkInit }) { this.chunks.push(chunk); }
  close() { this.state = "closed"; }
}

class ViewerSocket {
  binaryType = "";
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  closes = 0;
  close() { this.closes++; }
  sendFrame(format: string) {
    const data = format === "hevc"
      ? [0, 0, 1, 0x40, 1, 0xaa, 0, 0, 1, 0x42, 1, 1, 1, 0x60, 0, 0, 3, 0, 0xb0, 0, 0, 3, 0, 0, 3, 0, 0x96, 0, 0, 1, 0x44, 1, 0xbb, 0, 0, 1, 0x26, 1, 0xcc]
      : [0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0xaa, 0, 0, 1, 0x68, 0xbb, 0, 0, 0, 1, 0x65, 0xcc];
    const bytes = new Uint8Array(16 + data.length);
    const header = new DataView(bytes.buffer);
    header.setBigUint64(0, 1n);
    header.setBigUint64(8, BigInt(Date.now()));
    bytes.set(data, 16);
    this.onmessage!({ data: bytes.buffer } as MessageEvent);
  }
}

const current: Session = {
  id: "session",
  device: { id: "simulator", name: "Test Simulator", kind: "simulator", platform: "iOS", runtime: "iOS 27", state: "Booted", available: true },
  accessibilityEnabled: false,
};

function captured(data: string) {
  const capture: CaptureState = {
    session: current,
    capturedAt: "2026-09-30T12:00:00.000Z",
    coordinateSpace: { width: 440, height: 956 },
    screenshot: { mimeType: "image/png", width: 440, height: 956 },
  };
  return { content: [{ type: "image", data, mimeType: "image/png" }], structuredContent: capture };
}

for (const mode of ["websocket", "relay-preview", "relay-host", "hevc-capture-failure", "hevc-decoder-failure", "hevc-preflight", "no-decoder", "motion", "lost-response"] as const) test(
  mode === "lost-response" ? "lost mutation replies make the old screenshot read-only until a new frame arrives" :
  mode === "motion" ? "live targets wait out slow navigation and remain usable on a continuously animated screen" :
  mode === "no-decoder" ? "missing WebCodecs starts stills immediately and preserves hold duration" :
  `${mode} viewer ignores obsolete starts, exposes fresh stills on failure, and resumes video after Retry`, async t => {
  const hevc = mode.startsWith("hevc");
  const relay = mode === "relay-preview" || mode === "relay-host";
  const host = mode === "relay-host";
  const documentTarget = new EventTarget();
  const document = Object.assign(documentTarget, { hidden: false, documentElement: new ViewerNode() });
  const window = Object.assign(new EventTarget(), { __SIM_STAGE_PREVIEW__: !host, location: { search: relay ? "?transport=mcp" : "" } });
  const screen = new ViewerNode();
  const canvas = new ViewerNode();
  const frame = new ViewerNode();
  const root = new ViewerNode();
  const gesture = new ViewerNode();
  const sockets: ViewerSocket[] = [];
  const decoders: ViewerDecoder[] = [];
  let now = 0, snapshot = 70;
  const timers = new Map<number, { callback: () => void; delay: number; at: number }>();
  const streams: Array<(result: unknown) => void> = [];
  const requestedCodecs: string[] = [];
  const probes: Array<(result: VideoDecoderSupport) => void> = [];
  const reads: Array<{ streamId: string; resolve: (result: unknown) => void }> = [];
  const served = new Map<string, number>();
  let currentStream = "";
  const stops: string[] = [];
  const attachments: unknown[] = [];
  const actions: unknown[] = [];
  const stills: Array<(result: unknown) => void> = [];
  let rejectReply = false;
  let finishInput!: () => void;
  const field = Object.assign(new EventTarget(), { focus() {}, blur() {}, value: "" });
  if (mode === "no-decoder") Object.assign(frame, { dataset: {}, querySelector: () => field, ownerDocument: { defaultView: window } });
  const calls: string[] = [];
  let timerId = 0;
  let frameNumber = 0;
  let streamNumber = 0;
  class BrowserSocket extends ViewerSocket {
    constructor() { super(); sockets.push(this); }
  }
  class BrowserDecoder extends ViewerDecoder {
    static async isConfigSupported(config: VideoDecoderConfig): Promise<VideoDecoderSupport> {
      if (mode === "hevc-preflight") return new Promise(resolve => { probes.push(resolve); });
      return { supported: hevc, config };
    }
    constructor(callbacks: VideoDecoderInit) { super(callbacks); decoders.push(this); }
  }
  const tool = async (name: string, args: Record<string, unknown>) => {
    calls.push(name);
    if (name === "sim_stage_status") return { content: [], structuredContent: { devices: [current.device], sessions: [current], warnings: [] } };
    if (name === "device_stream") {
      assert.equal(args.initialBatch, relay ? true : undefined);
      requestedCodecs.push(args.codec as string);
      return new Promise(resolve => { streams.push(resolve); });
    }
    if (name === "device_stream_read") return new Promise(resolve => { reads.push({ streamId: args.streamId as string, resolve }); });
    if (name === "device_stream_stop") { stops.push(args.streamId as string); return { content: [], structuredContent: { stopped: true } }; }
    if (name === "device_capture" && mode === "motion") {
      const result = captured("still");
      const value = result.structuredContent;
      value.session = { ...current, accessibilityEnabled: true };
      value.snapshot = args.background && now < 1800 ? 70 : snapshot;
      value.hierarchy = value.snapshot === 70 ? "Old controls" : "Current controls";
      if (args.screenshot === "never") { delete value.screenshot; result.content = []; }
      return result;
    }
    if (name === "device_capture") return captured("initial-still");
    if (mode === "lost-response" && name === "device_frame") return new Promise(resolve => stills.push(resolve));
    if (rejectReply && (name === "device_action" || name === "device_settings")) {
      return { isError: true, content: [{ type: "text", text: "Lost device reply" }] };
    }
    if (name === "device_action") {
      actions.push(args.action);
      if (mode === "no-decoder") await new Promise<void>(resolve => { finishInput = resolve; });
      return captured("action-still");
    }
    if (name === "device_keyboard") return { content: [], structuredContent: {} };
    if (name === "device_frame") return captured(`fallback-${++frameNumber}`);
    throw new Error(`Unexpected tool ${name}`);
  };
  if (host) {
    t.mock.method(App.prototype, "connect", async () => {});
    t.mock.method(App.prototype, "setupSizeChangedNotifications", () => () => {});
    t.mock.method(App.prototype, "callServerTool", async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => tool(name, args));
    t.mock.method(App.prototype, "getHostCapabilities", () => ({ updateModelContext: { image: {} } }));
    t.mock.method(App.prototype, "getHostContext", () => ({ theme: "light" }));
    t.mock.method(App.prototype, "updateModelContext", async (payload: unknown) => { attachments.push(payload); return {}; });
  }
  const replacements = {
    document, window,
    requestAnimationFrame: (callback: FrameRequestCallback) => setImmediate(() => callback(performance.now())),
    cancelAnimationFrame: (id: ReturnType<typeof setImmediate>) => clearImmediate(id),
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ maxHeight: "none" }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    VideoDecoder: mode === "no-decoder" || mode === "lost-response" ? undefined : BrowserDecoder, WebSocket: BrowserSocket,
    ...(mode === "motion" ? { performance: { now: () => now } } : {}),
    EncodedVideoChunk: class { constructor(readonly init: EncodedVideoChunkInit) {} },
    Image: class { src = ""; async decode() {} },
    setTimeout: (callback: () => void, delay: number) => { const id = ++timerId; timers.set(id, { callback, delay, at: now + delay }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    fetch: async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(init.body as string) as { name: string; arguments: Record<string, unknown> };
      const result = await tool(name, args);
      return { ok: true, async json() { return result; } };
    },
  };
  const previous = Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const flush = async () => { await new Promise<void>(resolve => setImmediate(resolve)); };
  const openStream = async () => {
    if (mode === "hevc-preflight") { probes.shift()?.({ supported: false }); }
    await flush();
    const resolve = streams.shift();
    assert.ok(resolve, "a stream descriptor was requested");
    const streamId = (++streamNumber).toString(16).padStart(48, "0");
    const format = requestedCodecs.at(-1);
    // An encoder that needs more than one long poll returns an empty first
    // batch. The relay-preview case exercises an older server without one.
    if (host) served.set(streamId, 1);
    resolve({
      content: [], structuredContent: { sessionId: current.id, streamId, url: "ws://127.0.0.1:1234/video/token", format, codec: format === "hevc" ? "hev1.1.6.L150.B0" : "avc1.42E01F", fps: 60 },
      ...(host && { _meta: { "sim-stage/video": { sessionId: current.id, streamId, sequence: 0, active: true, frames: [] } } }),
    });
    currentStream = streamId;
    await flush();
    return streamId;
  };
  // The server answers pipelined reads in order and numbers each batch it serves.
  const takeRead = () => {
    const index = reads.findIndex(read => read.streamId === currentStream);
    assert.ok(index >= 0, "the current relay has a read awaiting its next batch");
    return reads.splice(index, 1)[0]!;
  };
  const deliverBatch = async (sessionId = current.id) => {
    const read = takeRead();
    const sequence = served.get(read.streamId) ?? 0;
    served.set(read.streamId, sequence + 1);
    read.resolve({ content: [{ type: "text", text: "Simulator video batch." }], _meta: { "sim-stage/video": { sessionId, streamId: read.streamId, sequence, active: true, frames: [{ id: sequence + 1, capturedAtUnixMs: Date.now(), ageMs: 0, data: Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0xaa, 0, 0, 1, 0x68, 0xbb, 0, 0, 0, 1, 0x65, 0xcc]).toString("base64") }] } } });
    await flush();
  };
  const failStream = async () => {
    if (relay) {
      const read = takeRead();
      read.resolve({ isError: true, content: [{ type: "text", text: "Simulator display unavailable." }] });
    } else sockets.at(-1)!.onerror!();
    await flush();
  };
  const fireTimer = (delay: number) => {
    const timer = [...timers.entries()].find(([, value]) => value.delay === delay);
    assert.ok(timer, `a ${delay}ms timer was scheduled`);
    timers.delete(timer[0]);
    timer[1].callback();
  };
  try {
    const module = new URL("../src/viewer-controller.ts", import.meta.url);
    const viewer = await import(module.href) as typeof import("../src/viewer-controller.js");
    await viewer.initializeViewer({ root: root as unknown as HTMLElement, screen: screen as unknown as HTMLImageElement, canvas: canvas as unknown as HTMLCanvasElement, frame: frame as unknown as HTMLElement, gesture: gesture as unknown as HTMLElement }).ready;
    if (host) await viewer.scanDevices();
    if (mode === "motion") {
      const advance = async (ms: number) => {
        const end = now + ms;
        for (;;) {
          const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
          if (!next || next[1].at > end) break;
          now = next[1].at;
          timers.delete(next[0]);
          next[1].callback();
          await flush();
        }
        now = end;
      };
      await openStream();
      const draw = async (elapsed: number) => {
        await advance(elapsed);
        sockets[0]!.sendFrame("h264");
        const decoder = decoders[0]!;
        decoder.callbacks.output({ timestamp: decoder.chunks.at(-1)!.init.timestamp, displayWidth: 440, displayHeight: 956, close() {} } as unknown as VideoFrame);
        await flush();
      };
      await draw(0);
      viewer.setTargetsVisible(true);
      await advance(0);
      assert.ok(viewer.getSnapshot().targetsReady);
      // The simulator still reported the old controls 380 ms into a 676 ms transition.
      await draw(430);
      for (let i = 0; i < 14; i++) {
        await draw(50);
        assert.equal(viewer.getSnapshot().targetsReady, false, "old controls must not reappear during navigation");
        assert.equal(viewer.getSnapshot().liveInput, true);
      }
      snapshot = 71;
      await advance(400);
      assert.ok(viewer.getSnapshot().targetsReady);
      assert.equal(viewer.getSnapshot().capture?.snapshot, 71, "refresh after navigation must bypass the old action result");
      canvas.rect = frame.rect = { left: 0, top: 0, width: 440, height: 956 };
      const steps: unknown[] = [];
      viewer.setStepRecorder(point => steps.push(point));
      const pointer = (type: string, clientX = 110) => frame.dispatchEvent(Object.assign(new Event(type), { pointerId: 7, button: 0, clientX, clientY: 239 }));
      pointer("pointerdown");
      snapshot++;
      await viewer.refreshCapture();
      pointer("pointerup");
      assert.equal(steps.length, 0, "a tap cannot target a different control on release");
      pointer("pointerdown");
      window.dispatchEvent(new Event("blur"));
      pointer("pointerup");
      pointer("pointerdown");
      pointer("pointermove", 170);
      pointer("pointerup");
      assert.equal(steps.length, 0, "focus loss and returning drags cannot become recorded taps");
      pointer("pointerdown");
      pointer("pointerup");
      assert.deepEqual(steps, [{ x: 110, y: 239 }]);
      viewer.setStepRecorder(undefined);

      const { stepResult } = await import("../src/capture-media.js");
      const action = (settled: boolean) => ({
        content: [{ type: "image" as const, data: "still", mimeType: "image/png" }],
        structuredContent: { ...captured("").structuredContent, snapshot, settled },
      });
      const count = calls.length;
      await stepResult(action(true), current.id);
      assert.equal(calls.length, count, "a settled step needs no extra capture");
      const unsettled = action(false);
      await stepResult(unsettled, current.id);
      assert.deepEqual(calls.slice(count), ["device_capture"], "static controls over animation need one confirmation");
      snapshot++;
      await assert.rejects(stepResult(unsettled, current.id), /controls changed/);

      const before = calls.length;
      for (let i = 0; i < 65; i++) await draw(50);
      assert.ok(viewer.getSnapshot().targetsReady, "static controls stay available over an animated background");
      assert.ok(calls.slice(before).filter(name => name === "device_capture").length <= 4, "don't read the tree per frame");
      snapshot++;
      for (let i = 0; i < 24; i++) await draw(50);
      assert.equal(viewer.getSnapshot().targetsReady, false, "changed controls require a fresh match during animation");
      assert.equal(viewer.getSnapshot().liveInput, true);
      return;
    }
    if (mode === "lost-response") {
      screen.rect = { left: 0, top: 0, width: 440, height: 956 };
      const tap = () => {
        for (const type of ["pointerdown", "pointerup"]) {
          frame.dispatchEvent(Object.assign(new Event(type), { pointerId: 1, button: 0, clientX: 110, clientY: 320 }));
        }
      };
      const refresh = async (data: string) => {
        fireTimer(60);
        stills.shift()!(captured(data));
        await flush();
        assert.equal(screen.src, `data:image/png;base64,${data}`);
        assert.equal(viewer.getSnapshot().inputReady, true);
      };
      rejectReply = true;
      tap();
      await flush();
      assert.equal(viewer.getSnapshot().notice, "Lost device reply");
      assert.equal(viewer.getSnapshot().busy, false);
      assert.equal(viewer.getSnapshot().inputReady, false);
      assert.equal(screen.src, "data:image/png;base64,initial-still");
      tap();
      assert.equal(calls.filter(name => name === "device_action").length, 1);
      await refresh("after-tap");

      assert.equal(await viewer.changeSettings(), false);
      assert.equal(viewer.getSnapshot().inputReady, true, "a failed read alone cannot disable input");
      assert.equal(await viewer.changeSettings({ appearance: "dark" }), false);
      assert.equal(viewer.getSnapshot().inputReady, false);
      await refresh("after-settings");

      fireTimer(60);
      await assert.rejects(viewer.connectedCall("device_settings", { settings: { appearance: "light" } }), /Lost device reply/);
      stills.shift()!(captured("stale"));
      await flush();
      assert.equal(viewer.getSnapshot().inputReady, false, "a read started before the failure cannot restore input");
      await refresh("after-comparison");
      rejectReply = false;
      tap();
      await flush();
      assert.equal(calls.filter(name => name === "device_action").length, 2, "the blocked tap is never replayed");
      return;
    }
    if (mode === "no-decoder") {
      assert.equal(viewer.getSnapshot().videoRetrying, false);
      assert.ok(viewer.getSnapshot().inputReady);
      screen.rect = { left: 0, top: 0, width: 440, height: 956 };
      for (const [type, timeStamp] of [["pointerdown", 100], ["pointerup", 980]] as const) {
        const event = Object.assign(new Event(type), { pointerId: 1, button: 0, clientX: 110, clientY: 320 });
        Object.defineProperty(event, "timeStamp", { value: timeStamp });
        frame.dispatchEvent(event);
      }
      field.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Enter" }));
      await flush();
      assert.deepEqual(actions, [{ type: "tap", x: 110, y: 320, duration: 0.88 }]);
      assert.ok(!calls.includes("device_keyboard"), "typing can't interrupt a still gesture that changes focus");
      finishInput();
      await flush();
      assert.ok(calls.includes("device_keyboard"));
      assert.ok(viewer.getSnapshot().refreshing);
      fireTimer(60);
      await flush();
      assert.equal(viewer.getSnapshot().refreshing, false);
      assert.equal(screen.src, "data:image/png;base64,fallback-1");
      assert.ok(!calls.includes("device_stream"));
      const pending = viewer.connectedCall("device_action", { action: { type: "tap", x: 110, y: 320 }, settle: true });
      viewer.setLive(false);
      viewer.setLive(true);
      fireTimer(60);
      await flush();
      assert.equal(viewer.getSnapshot().inputReady, true);
      finishInput();
      await assert.rejects(pending, /viewer changed/i, "an interrupted replay cannot continue after resuming the same device");
      return;
    }
    if (mode === "hevc-preflight") {
      assert.equal(streams.length, 0);
      document.hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      probes.shift()!({ supported: true });
      await flush();
      assert.equal(requestedCodecs.length, 0, "a late capability result cannot create a hidden viewer's stream");
      document.hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      probes.shift()!({ supported: false });
      await flush();
    }
    assert.equal(viewer.getSnapshot().noticeError, false);
    assert.equal(streams.length, 1);
    assert.equal(screen.src, "data:image/png;base64,initial-still");

    // A descriptor that arrives after the viewer hides must never open a socket.
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    const obsoleteId = await openStream();
    assert.equal(sockets.length, 0);
    assert.ok(stops.includes(obsoleteId), "obsolete descriptors are released by their own stream ID");
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await openStream();
    assert.equal(sockets.length, relay ? 0 : 1);
    if (hevc && mode !== "hevc-preflight") {
      assert.equal(requestedCodecs.at(-1), "hevc");
      if (mode === "hevc-decoder-failure") decoders.at(-1)!.callbacks.error(new DOMException("HEVC decoding unavailable."));
      else await failStream();
      await flush();
      assert.match(viewer.getSnapshot().videoMessage, /Switching to H.264/);
      assert.equal(canvas.hidden, true);
      assert.equal(frame.hidden, false);
      fireTimer(0);
      await openStream();
      assert.equal(requestedCodecs.at(-1), "h264");
    } else assert.ok(requestedCodecs.every(codec => codec === "h264"));
    if (relay) {
      await deliverBatch();
      assert.equal(decoders.at(-1)!.chunks.length, 1, "the player consumes H.264 from tool metadata");
    }
    if (!relay) sockets.at(-1)!.sendFrame(requestedCodecs.at(-1)!);
    decoders.at(-1)!.callbacks.output({ timestamp: decoders.at(-1)!.chunks.at(-1)!.init.timestamp, displayWidth: 440, displayHeight: 956, close() {} } as unknown as VideoFrame);
    await flush();
    assert.equal(viewer.getSnapshot().videoReady, true);
    assert.equal(canvas.hidden, false);

    if (host) {
      assert.equal(viewer.getSnapshot().contextEnabled, true);
      await viewer.attachScreen();
      assert.equal(attachments.length, 1, "standard model context remains supported without experimental extensions");
    }
    if (relay) await deliverBatch("another-session");
    else await failStream();
    assert.equal(viewer.getSnapshot().videoReady, false);
    assert.equal(canvas.hidden, false, "don't expose the old screenshot while reconnecting");
    assert.equal(frame.hidden, false);
    assert.equal(viewer.getSnapshot().videoRetrying, true);
    assert.equal(viewer.getSnapshot().inputReady, false);
    fireTimer(60);
    await flush();
    assert.equal(screen.src, "data:image/png;base64,fallback-1");
    assert.equal(viewer.getSnapshot().inputReady, true, "a fresh still restores input during reconnect");
    await viewer.performAction({ type: "button", button: "home" });
    assert.equal(screen.src, "data:image/png;base64,action-still");
    assert.equal(canvas.hidden, true);

    // A previously working stream reconnects at once. Failed starts back off.
    for (const delay of [0, 1000, 2000]) {
      fireTimer(delay);
      await openStream();
      await failStream();
    }
    assert.equal(viewer.getSnapshot().videoError, true);
    fireTimer(60);
    await flush();
    assert.ok(calls.includes("device_frame"));
    assert.equal(screen.src, "data:image/png;base64,fallback-2");
    assert.equal(viewer.getSnapshot().videoRetrying, false);
    assert.equal(canvas.hidden, true);

    viewer.setLive(false);
    assert.equal(timers.size, 0, "paused fallback does not poll or reconnect");
    viewer.setLive(true);
    await openStream();
    assert.equal(viewer.getSnapshot().inputReady, false, "resuming must wait for a fresh image");
    if (relay) await deliverBatch();
    if (!relay) sockets.at(-1)!.sendFrame(requestedCodecs.at(-1)!);
    decoders.at(-1)!.callbacks.output({ timestamp: decoders.at(-1)!.chunks.at(-1)!.init.timestamp, displayWidth: 440, displayHeight: 956, close() {} } as unknown as VideoFrame);
    await flush();
    assert.equal(viewer.getSnapshot().videoReady, true);
    assert.equal(canvas.hidden, false);
    assert.equal(viewer.getSnapshot().videoError, false);

    viewer.retryVideo();
    assert.equal(canvas.hidden, false);
    assert.equal(viewer.getSnapshot().inputReady, false);
    if (relay) {
      const oldDecoder = decoders.at(-1)!;
      const chunks = oldDecoder.chunks.length;
      await deliverBatch();
      assert.equal(oldDecoder.chunks.length, chunks, "a stopped relay cannot render a late batch");
    }
    await openStream();
    if (hevc && mode !== "hevc-preflight") assert.equal(requestedCodecs.at(-1), "hevc", "explicit Retry permits a fresh HEVC attempt");
    if (relay) await deliverBatch();
    if (!relay) sockets.at(-1)!.sendFrame(requestedCodecs.at(-1)!);
    decoders.at(-1)!.callbacks.output({ timestamp: decoders.at(-1)!.chunks.at(-1)!.init.timestamp, displayWidth: 440, displayHeight: 956, close() {} } as unknown as VideoFrame);
    await flush();
    assert.equal(viewer.getSnapshot().videoReady, true);
    if (mode === "websocket") {
      canvas.rect = screen.rect = { left: 0, top: 0, width: 440, height: 956 };
      rejectReply = true;
      assert.equal(await viewer.performAction({ type: "button", button: "lock" }), false);
      assert.equal(viewer.getSnapshot().liveInput, true, "a failed action does not freeze healthy live video");
      viewer.setLive(false);
      assert.equal(canvas.hidden, false, "pause must leave the displayed frame intact");
      const requests = calls.length;
      assert.equal(await viewer.performAction({ type: "button", button: "home" }), false);
      assert.equal(await viewer.changeSettings({ appearance: "dark" }), false);
      await assert.rejects(viewer.connectedCall("simulator_utilities", { operation: { type: "openURL" } }), /Resume/);
      for (const type of ["pointerdown", "pointerup"]) {
        frame.dispatchEvent(Object.assign(new Event(type), { pointerId: 1, button: 0, clientX: 120, clientY: 320 }));
      }
      frame.dispatchEvent(Object.assign(new Event("wheel"), { deltaX: 0, deltaY: 100 }));
      assert.equal(calls.length, requests, "a frozen frame is read-only");
    }
    window.dispatchEvent(new Event("pagehide"));
    assert.equal(viewer.getSnapshot().ended, true);
    assert.equal(timers.size, 0);
    assert.ok(sockets.every(socket => socket.closes === 1));
    assert.ok(decoders.every(decoder => decoder.state === "closed"));
    assert.equal(stops.length, streamNumber, "every stream is stopped exactly once");
  } finally {
    window.dispatchEvent(new Event("pagehide"));
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  }
});

test("live video keeps one read pending and streams touches and Home without Xcode", async () => {
  const document = Object.assign(new EventTarget(), { hidden: false, documentElement: new ViewerNode() });
  const window = Object.assign(new EventTarget(), { __SIM_STAGE_PREVIEW__: true, location: { search: "?transport=mcp" }, devicePixelRatio: 2 });
  const [screen, canvas, frame, root, gesture, stage] = Array.from({ length: 6 }, () => new ViewerNode());
  Object.assign(stage, { clientWidth: 400, clientHeight: 780 });
  frame.parentElement = stage;
  canvas.rect = { left: 100, top: 50, width: 200, height: 400 };
  frame.rect = { left: 100, top: 50, width: 200, height: 400 };
  const decoders: ViewerDecoder[] = [];
  const reads: Array<{ resolve: (result: unknown) => void }> = [];
  const inputs: Array<{ events: unknown[]; resolve: (result: unknown) => void }> = [];
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const tool = async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === "sim_stage_status") return { content: [], structuredContent: { devices: [current.device], sessions: [current], warnings: [] } };
    if (name === "device_capture") {
      const result = captured("still");
      if (args.accessibilityEnabled) {
        result.structuredContent.session = { ...current, accessibilityEnabled: true };
        result.structuredContent.hierarchy = "Button: Settings";
      }
      if (args.screenshot === "never") {
        delete result.structuredContent.screenshot;
        result.content = [];
      }
      return result;
    }
    if (name === "device_stream") return {
      ...batch(0, [0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0xaa, 0, 0, 1, 0x68, 0xbb, 0, 0, 0, 1, 0x65, 0xcc]),
      structuredContent: { sessionId: current.id, streamId: "1".padStart(48, "0"), url: "ws://blocked", format: "h264", codec: "avc1.42E01F", fps: 60 },
    };
    if (name === "device_stream_read") return new Promise(resolve => { reads.push({ resolve }); });
    if (name === "device_input") return new Promise(resolve => { inputs.push({ events: args.events as unknown[], resolve }); });
    if (name === "device_action") return captured("action-still");
    if (name === "device_stream_stop") return { content: [], structuredContent: { stopped: true } };
    if (name === "device_connect") return { isError: true, content: [{ type: "text", text: "Other Simulator is unavailable." }] };
    throw new Error(`Unexpected tool ${name}`);
  };
  const batch = (sequence: number, unit: number[], extra: Record<string, unknown> = {}) => ({ content: [], _meta: { "sim-stage/video": { sessionId: current.id, streamId: "1".padStart(48, "0"), sequence, active: true, frames: [{ id: sequence + 1, capturedAtUnixMs: Date.now(), ageMs: 0, data: Buffer.from(unit).toString("base64") }], ...extra } } });
  const replacements = {
    document, window,
    requestAnimationFrame: (callback: FrameRequestCallback) => setImmediate(() => callback(performance.now())),
    cancelAnimationFrame: (id: ReturnType<typeof setImmediate>) => clearImmediate(id),
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ maxHeight: "498px" }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    VideoDecoder: class extends ViewerDecoder { static async isConfigSupported() { return { supported: false }; } constructor(callbacks: VideoDecoderInit) { super(callbacks); decoders.push(this); } },
    EncodedVideoChunk: class { constructor(readonly init: EncodedVideoChunkInit) {} },
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(init.body as string) as { name: string; arguments: Record<string, unknown> };
      const result = await tool(name, args);
      return { ok: true, async json() { return result; } };
    },
  };
  const previous = Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const flush = async () => { for (let index = 0; index < 4; index++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const pointer = (type: string, clientX: number, clientY: number, timeStamp: number, extras: Partial<PointerEvent> = {}) => {
    const event = Object.assign(new Event(type), { button: 0, pointerId: 7, clientX, clientY, ...extras });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    frame.dispatchEvent(event);
  };
  try {
    const module = new URL("../src/viewer-controller.ts", import.meta.url);
    const viewer = await import(module.href) as typeof import("../src/viewer-controller.js");
    await viewer.initializeViewer({ root: root as unknown as HTMLElement, screen: screen as unknown as HTMLImageElement, canvas: canvas as unknown as HTMLCanvasElement, frame: frame as unknown as HTMLElement, gesture: gesture as unknown as HTMLElement }).ready;
    await flush();
    assert.equal(calls.find(call => call.name === "device_stream")!.args.maxDimension, 1024, "video is sized to the frame's device pixels");
    assert.equal(reads.length, 1, "one read is pending, leaving host request capacity for input");
    assert.equal(decoders[0]!.chunks.length, 1, "the opening keyframe was decoded before the first standalone read returned");
    const activity = [{ id: 1, summary: "Tap Settings", at: new Date().toISOString() }];
    reads[0]!.resolve(batch(1, [0, 0, 1, 0x41, 0xcc], { activity }));
    await flush();
    assert.equal(reads.length, 2, "the next read starts once a batch arrives");
    assert.deepEqual(decoders[0]!.chunks.map(chunk => chunk.init.type), ["key", "delta"]);
    decoders[0]!.callbacks.output({ timestamp: decoders[0]!.chunks.at(-1)!.init.timestamp, displayWidth: 402, displayHeight: 874, close() {} } as unknown as VideoFrame);
    await flush();
    assert.equal(viewer.getSnapshot().liveInput, true);

    viewer.setTargetsVisible(true);
    await viewer.setAccessibility(true);
    assert.equal(calls.at(-1)?.args.screenshot, "never", "an accessibility refresh should reuse the displayed live pixels");
    await viewer.connectedCall("device_capture", { accessibilityEnabled: false, updateAccessibilityPreference: false });
    assert.equal(viewer.getSnapshot().activity?.summary, "Tap Settings");
    assert.ok(viewer.getSnapshot().session?.accessibilityEnabled, "a one-off screenshot cannot change viewer preferences");
    assert.equal(viewer.getSnapshot().targetsReady, true);
    pointer("pointerdown", 150, 150, 1000);
    assert.equal(viewer.getSnapshot().activity, undefined, "local input clears a prior agent mark");
    assert.equal(viewer.getSnapshot().targetsReady, false, "a gesture immediately retires old accessibility targets");
    assert.equal(await viewer.performAction({ type: "tap", element: { ref: "e1" } }), false);
    await flush();
    assert.deepEqual(inputs.map(input => input.events), [[{ type: "down", x: 0.25, y: 0.25, dt: 0 }]]);
    pointer("pointermove", 150, 170, 1016);
    pointer("pointermove", 150, 190, 1033);
    await flush();
    assert.equal(inputs.length, 1, "moves wait while a batch is in flight");
    inputs[0]!.resolve({ content: [], structuredContent: { delivered: 1 } });
    await flush();
    assert.deepEqual(inputs[1]!.events, [{ type: "move", x: 0.25, y: 0.3, dt: 16 }, { type: "move", x: 0.25, y: 0.35, dt: 17 }]);
    pointer("pointerup", 150, 190, 1050);
    inputs[1]!.resolve({ content: [], structuredContent: { delivered: 2 } });
    await flush();
    assert.deepEqual(inputs[2]!.events, [{ type: "up", x: 0.25, y: 0.35, dt: 17 }]);
    inputs[2]!.resolve({ content: [], structuredContent: { delivered: 1 } });
    await flush();
    pointer("pointerdown", 150, 150, 1100, { altKey: true });
    assert.deepEqual(inputs.at(-1)!.events, [{ type: "down", x: 0.25, y: 0.25, second: { x: 0.49, y: 0.25 }, dt: 50 }]);
    window.dispatchEvent(new Event("blur"));
    pointer("lostpointercapture", 150, 150, 1120);
    pointer("pointerup", 150, 150, 1125);
    assert.deepEqual(inputs.slice(3).flatMap(i => i.events).map(e => (e as PointerEvent).type), ["down", "cancel"]);
    assert.equal(frame.captured.size, 0);
    inputs.at(-1)!.resolve({ content: [], structuredContent: { delivered: 1 } });
    inputs.at(-2)!.resolve({ isError: true, content: [{ type: "text", text: "Superseded by cancel" }] });
    await flush();
    assert.equal(viewer.getSnapshot().liveInput, true, "a late cancelled request must not degrade input");

    pointer("pointerdown", 150, 150, 1200, { pointerType: "touch" });
    pointer("pointerdown", 250, 150, 1210, { pointerType: "touch", pointerId: 8 });
    pointer("pointermove", 270, 150, 1220, { pointerType: "touch", pointerId: 8 });
    pointer("pointerup", 270, 150, 1230, { pointerType: "touch", pointerId: 8 });
    pointer("pointerup", 150, 150, 1240, { pointerType: "touch" });
    inputs.at(-1)!.resolve({ content: [], structuredContent: { delivered: 1 } });
    await flush();
    assert.deepEqual(inputs.at(-1)!.events, [
      { type: "move", x: 0.25, y: 0.25, second: { x: 0.75, y: 0.25 }, dt: 10 },
      { type: "move", x: 0.25, y: 0.25, second: { x: 0.85, y: 0.25 }, dt: 10 },
      { type: "move", x: 0.25, y: 0.25, dt: 10 },
      { type: "up", x: 0.25, y: 0.25, dt: 10 },
    ]);
    assert.equal(frame.captured.size, 0);
    inputs.at(-1)!.resolve({ content: [], structuredContent: { delivered: 4 } });
    await viewer.performAction({ type: "button", button: "home" });
    await flush();
    assert.equal(inputs.at(-1)!.events.length, 1);
    assert.equal((inputs.at(-1)!.events[0] as { type: string }).type, "home");
    assert.equal(calls.some(call => call.name === "device_action"), false, "live input never waits on Xcode");

    // A failed live delivery falls back to Xcode input for the next gesture.
    const liveAttempts = inputs.length;
    inputs.at(-1)!.resolve({ isError: true, content: [{ type: "text", text: "Live input is unavailable: SimulatorKit is missing." }] });
    await flush();
    assert.equal(viewer.getSnapshot().liveInput, false);
    assert.match(viewer.getSnapshot().inputError!, /SimulatorKit is missing/);
    pointer("pointerdown", 150, 150, 2000);
    pointer("pointerup", 150, 150, 2050);
    await flush();
    assert.equal(inputs.length, liveAttempts);
    assert.deepEqual(calls.find(call => call.name === "device_action")!.args.action, { type: "tap", x: 110, y: 239 });
    assert.match(viewer.getSnapshot().inputError!, /SimulatorKit is missing/, "successful slow input doesn't hide a failed live delivery");

    // A device the agent connected before the viewer opened is not followed; a later one is.
    reads[1]!.resolve(batch(2, [0, 0, 1, 0x41, 0xcc], { activity, focus: { deviceId: "stale", deviceName: "Stale Simulator", at: "2000-01-01T00:00:00.000Z" } }));
    await flush();
    assert.equal(viewer.getSnapshot().activity, undefined, "a repeated activity does not restore an obsolete mark");
    assert.equal(calls.some(call => call.name === "device_connect"), false);
    reads[2]!.resolve(batch(3, [0, 0, 1, 0x41, 0xcc], { focus: { deviceId: "other", deviceName: "Other Simulator", at: new Date(Date.now() + 1000).toISOString() } }));
    await flush();
    assert.deepEqual(calls.filter(call => call.name === "device_connect").map(call => call.args), [{ deviceId: "other" }]);
    assert.match(viewer.getSnapshot().notice, /Other Simulator is unavailable/);

    // A skipped batch would corrupt the decoder's reference chain, so video reconnects instead.
    reads[3]!.resolve(batch(5, [0, 0, 1, 0x41, 0xcc]));
    await flush();
    assert.equal(viewer.getSnapshot().videoReady, false);
    assert.match(viewer.getSnapshot().videoMessage, /out of order/);
  } finally {
    window.dispatchEvent(new Event("pagehide"));
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  }
});

test("surface attachments dispose listeners and ignore late observations and actions after remount", async () => {
  class TrackedTarget extends EventTarget {
    listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    override addEventListener(type: string, callback: EventListenerOrEventListenerObject | null, options?: AddEventListenerOptions | boolean) {
      if (callback) { const listeners = this.listeners.get(type) ?? new Set(); listeners.add(callback); this.listeners.set(type, listeners); }
      super.addEventListener(type, callback, options);
    }
    override removeEventListener(type: string, callback: EventListenerOrEventListenerObject | null, options?: EventListenerOptions | boolean) {
      if (callback) this.listeners.get(type)?.delete(callback);
      super.removeEventListener(type, callback, options);
    }
  }
  const document = Object.assign(new TrackedTarget(), { hidden: false, documentElement: new ViewerNode() });
  const window = Object.assign(new TrackedTarget(), { __SIM_STAGE_PREVIEW__: true, location: { search: "" } });
  const nodes = () => {
    const [root, screen, canvas, frame, gesture] = Array.from({ length: 5 }, () => new ViewerNode());
    return { root: root as unknown as HTMLElement, screen: screen as unknown as HTMLImageElement, canvas: canvas as unknown as HTMLCanvasElement, frame: frame as unknown as HTMLElement, gesture: gesture as unknown as HTMLElement };
  };
  let existing = true;
  let lateCapture: ((result: unknown) => void) | undefined;
  let lateAction: ((result: unknown) => void) | undefined;
  let settings: Record<string, unknown> | undefined;
  const calls: string[] = [];
  let disconnects = 0;
  const replacements = {
    document, window,
    matchMedia: () => ({ matches: false }),
    IntersectionObserver: class { observe() {} disconnect() { disconnects++; } },
    setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(init.body as string);
      calls.push(name);
      let result: unknown;
      if (name === "sim_stage_status") result = { content: [], structuredContent: { devices: [current.device], sessions: existing ? [current] : [], warnings: [] } };
      else if (name === "device_capture") result = await new Promise(resolve => { lateCapture = resolve; });
      else if (name === "device_connect") result = { ...captured("connection-still"), structuredContent: { ...current, origin: "started", observation: captured("").structuredContent } };
      else if (name === "device_action") result = await new Promise(resolve => { lateAction = resolve; });
      else if (name === "device_settings") { settings = args.settings; result = { ...captured("settings-still"), structuredContent: { ...captured("").structuredContent, settings: { appearance: "dark" } } }; }
      else throw new Error(`Unexpected tool ${name}`);
      return { ok: true, async json() { return result; } };
    },
  };
  const previous = Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const flush = async () => { for (let index = 0; index < 4; index++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const viewer = await import("../src/viewer-controller.js");
  let mounted: ReturnType<typeof viewer.initializeViewer> | undefined;
  try {
    const oldNodes = nodes();
    const old = viewer.initializeViewer(oldNodes);
    viewer.setLive(false);
    await flush();
    assert.ok(lateCapture);
    assert.equal(window.listeners.get("pagehide")?.size, 1);
    old.dispose();
    assert.equal(window.listeners.get("pagehide")?.size, 0);
    assert.equal(document.listeners.get("visibilitychange")?.size, 0);
    existing = false;
    const currentNodes = nodes();
    mounted = viewer.initializeViewer(currentNodes);
    await mounted.ready;
    lateCapture!(captured("obsolete-still"));
    await old.ready;
    await flush();
    assert.equal(viewer.getSnapshot().session, undefined);
    assert.equal(currentNodes.screen.src, "");
    assert.equal(viewer.getSnapshot().busy, false);
    assert.equal(window.listeners.get("pagehide")?.size, 1);
    await viewer.connectDevice(current.device.id);
    assert.equal(currentNodes.screen.src, "data:image/png;base64,connection-still");
    assert.equal(calls.filter(name => name === "device_capture").length, 1, "connection uses its current observation without another capture");
    await viewer.changeSettings();
    assert.equal(settings, undefined, "explicit settings refresh omits mutation settings");
    assert.equal(viewer.getSnapshot().settings.appearance, "dark");
    const action = viewer.performAction({ type: "button", button: "lock" });
    await flush();
    assert.ok(lateAction);
    mounted.dispose();
    const lastNodes = nodes();
    mounted = viewer.initializeViewer(lastNodes);
    viewer.setLive(false);
    await mounted.ready;
    lateAction!(captured("obsolete-action"));
    await action;
    assert.equal(lastNodes.screen.src, "");
    assert.equal(viewer.getSnapshot().busy, false);
    old.dispose();
    assert.equal(window.listeners.get("pagehide")?.size, 1, "an old disposer cannot end the current attachment");
    mounted.dispose();
    assert.equal(disconnects, 3);
    assert.equal(window.listeners.get("pagehide")?.size, 0);
  } finally {
    mounted?.dispose();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  }
});

test("switching devices resets still polling without letting an old completion clear the new request", async () => {
  const document = Object.assign(new EventTarget(), { hidden: false, documentElement: new ViewerNode() });
  const window = Object.assign(new EventTarget(), { __SIM_STAGE_PREVIEW__: true, location: { search: "" } });
  const [root, screen, canvas, frame, gesture] = Array.from({ length: 5 }, () => new ViewerNode());
  const physical = (id: string): Session => ({ ...current, id, device: { ...current.device, id, name: id, kind: "device" } });
  let selected = physical("first");
  const frames: Array<{ session: Session; resolve: (value: unknown) => void }> = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let timerId = 0;
  const observation = (session: Session, data: string) => ({ ...captured(data), structuredContent: { ...captured("").structuredContent, session } });
  const replacements = {
    document, window, matchMedia: () => ({ matches: false }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    Image: class { src = ""; async decode() {} },
    setTimeout: (callback: () => void, delay: number) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    fetch: async (_url: string, init: RequestInit) => {
      const { name } = JSON.parse(init.body as string);
      const result = name === "sim_stage_status" ? { content: [], structuredContent: { devices: [selected.device], sessions: [selected], warnings: [] } }
        : name === "device_capture" ? observation(selected, `${selected.id}-still`)
          : name === "device_frame" ? await new Promise(resolve => frames.push({ session: selected, resolve }))
            : assert.fail(`Unexpected tool ${name}`);
      return { ok: true, async json() { return result; } };
    },
  };
  const previous = Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const viewer = await import("../src/viewer-controller.js");
  const flush = async () => { for (let index = 0; index < 4; index++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const poll = () => {
    const scheduled = [...timers][0];
    assert.ok(scheduled, "the current device has a still poll scheduled");
    timers.delete(scheduled[0]);
    scheduled[1].callback();
  };
  let mounted: ReturnType<typeof viewer.initializeViewer> | undefined;
  try {
    mounted = viewer.initializeViewer({ root: root as unknown as HTMLElement, screen: screen as unknown as HTMLImageElement, canvas: canvas as unknown as HTMLCanvasElement, frame: frame as unknown as HTMLElement, gesture: gesture as unknown as HTMLElement });
    await mounted.ready;
    poll();
    await flush();
    assert.equal(frames.length, 1);
    selected = physical("second");
    await viewer.scanDevices();
    poll();
    await flush();
    assert.equal(frames.length, 2, "switching clears the old device's pending streaming flag");
    frames[0]!.resolve(observation(frames[0]!.session, "old-frame"));
    await flush();
    viewer.setLive(true);
    assert.equal([...timers.values()].some(timer => timer.delay === 60), false, "the old completion cannot clear the second device's in-flight request");
    assert.equal(screen.src, "data:image/png;base64,second-still");
    frames[1]!.resolve(observation(frames[1]!.session, "second-frame"));
    await flush();
    assert.equal(screen.src, "data:image/png;base64,second-frame");
    poll();
    await flush();
    assert.equal(frames.length, 3, "polling continues after the current request completes");
    viewer.setLive(false);
    viewer.setLive(true);
    poll();
    assert.equal(frames.length, 4, "resume must not block on a pre-pause request");
    frames[2]!.resolve(observation(selected, "stale-before-pause"));
    await flush();
    assert.equal(viewer.getSnapshot().inputReady, false);
    assert.equal(screen.src, "data:image/png;base64,second-frame");
    frames[3]!.resolve(observation(selected, "fresh-after-resume"));
    await flush();
    assert.equal(viewer.getSnapshot().inputReady, true);
    assert.equal(screen.src, "data:image/png;base64,fresh-after-resume");
    poll();
    frames[4]!.resolve({ isError: true, content: [{ type: "text", text: "Display disconnected" }] });
    await flush();
    assert.equal(viewer.getSnapshot().inputReady, false);
    assert.equal(viewer.getSnapshot().notice, "Display disconnected");
    poll();
    frames[5]!.resolve(observation(selected, "recovered"));
    await flush();
    assert.equal(viewer.getSnapshot().inputReady, true);
    assert.equal(viewer.getSnapshot().noticeError, false, "a recovered display retires its own stale warning");
  } finally {
    mounted?.dispose();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  }
});

test("host size notifications attach after an active handshake and dispose once per attachment", async t => {
  const document = Object.assign(new EventTarget(), { hidden: false, documentElement: new ViewerNode() });
  const window = Object.assign(new EventTarget(), { location: { search: "" } });
  const [root, screen, canvas, frame, gesture] = Array.from({ length: 5 }, () => new ViewerNode());
  const handshakes: Array<() => void> = [];
  let attached = 0;
  let disposed = 0;
  t.mock.method(App.prototype, "connect", function () {
    return new Promise<void>(resolve => handshakes.push(resolve));
  });
  t.mock.method(App.prototype, "setupSizeChangedNotifications", () => { attached++; return () => { disposed++; }; });
  t.mock.method(App.prototype, "getHostContext", () => ({ theme: "light" }));
  const replacements = { document, window, IntersectionObserver: class { observe() {} disconnect() {} }, setTimeout: () => 0, clearTimeout: () => {} };
  const previous = Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const viewer = await import("../src/viewer-controller.js");
  const nodes = { root: root as unknown as HTMLElement, screen: screen as unknown as HTMLImageElement, canvas: canvas as unknown as HTMLCanvasElement, frame: frame as unknown as HTMLElement, gesture: gesture as unknown as HTMLElement };
  let mounted: ReturnType<typeof viewer.initializeViewer> | undefined;
  try {
    const obsolete = viewer.initializeViewer(nodes);
    obsolete.dispose();
    mounted = viewer.initializeViewer(nodes);
    handshakes[0]!();
    await obsolete.ready;
    assert.equal(attached, 0, "an ended handshake cannot create a size observer");
    handshakes[1]!();
    await mounted.ready;
    assert.equal(attached, 1);
    mounted.dispose();
    mounted.dispose();
    assert.equal(disposed, 1);
    mounted = viewer.initializeViewer(nodes);
    handshakes[2]!();
    await mounted.ready;
    assert.equal(attached, 2);
    assert.equal(disposed, 1);
    mounted.dispose();
    assert.equal(disposed, 2);
  } finally {
    mounted?.dispose();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  }
});

test("switching video devices resets coordinate refresh and protects the new refresh from old replies", async () => {
  const document = Object.assign(new EventTarget(), { hidden: false, documentElement: new ViewerNode() });
  const window = Object.assign(new EventTarget(), { __SIM_STAGE_PREVIEW__: true, location: { search: "?transport=mcp" } });
  const [root, screen, canvas, frame, gesture] = Array.from({ length: 5 }, () => new ViewerNode());
  let selected = current;
  let now = 2000;
  const decoders: ViewerDecoder[] = [];
  const captures = new Map<string, number>();
  const pending: Array<{ session: Session; resolve: (value: unknown) => void }> = [];
  const reads: Array<{ session: Session; resolve: (value: unknown) => void }> = [];
  const streamIds = new Map<string, string>();
  const sequences = new Map<string, number>();
  const utilities: unknown[] = [];
  const observation = (session: Session, data: string, landscape = false) => ({ ...captured(data), structuredContent: { ...captured("").structuredContent, session, coordinateSpace: landscape ? { width: 956, height: 440 } : { width: 440, height: 956 } } });
  const replacements = {
    document, window, performance: { now: () => now },
    matchMedia: () => ({ matches: false }), getComputedStyle: () => ({ maxHeight: "none" }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    VideoDecoder: class extends ViewerDecoder { static async isConfigSupported() { return { supported: false }; } constructor(callbacks: VideoDecoderInit) { super(callbacks); decoders.push(this); } },
    EncodedVideoChunk: class { constructor(readonly init: EncodedVideoChunkInit) {} },
    setTimeout: () => 0, clearTimeout: () => {},
    requestAnimationFrame: (callback: FrameRequestCallback) => setImmediate(() => callback(now)),
    cancelAnimationFrame: (id: ReturnType<typeof setImmediate>) => clearImmediate(id),
    fetch: async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(init.body as string);
      let result: unknown;
      if (name === "sim_stage_status") result = { content: [], structuredContent: { devices: [selected.device], sessions: [selected], warnings: [] } };
      else if (name === "device_capture") {
        const count = (captures.get(args.sessionId) ?? 0) + 1;
        captures.set(args.sessionId, count);
        result = count === 1 ? observation(selected, `${selected.id}-initial`) : await new Promise(resolve => pending.push({ session: selected, resolve }));
      } else if (name === "device_stream") {
        const streamId = (streamIds.size + 1).toString().padStart(48, "0");
        streamIds.set(selected.id, streamId);
        result = { content: [], structuredContent: { sessionId: selected.id, streamId, url: "ws://blocked", format: "h264", codec: "avc1.42E01F", fps: 60 } };
      } else if (name === "device_stream_read") result = await new Promise(resolve => reads.push({ session: selected, resolve }));
      else if (name === "simulator_utilities") { utilities.push(args); result = { content: [], structuredContent: {} }; }
      else if (name === "device_stream_stop") result = { content: [], structuredContent: { stopped: true } };
      else throw new Error(`Unexpected tool ${name}`);
      return { ok: true, async json() { return result; } };
    },
  };
  const previous = Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const viewer = await import("../src/viewer-controller.js");
  const flush = async () => { for (let index = 0; index < 4; index++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const showLandscape = async () => {
    const index = reads.findIndex(read => read.session.id === selected.id);
    assert.ok(index >= 0);
    const read = reads.splice(index, 1)[0]!;
    const sequence = sequences.get(selected.id) ?? 0;
    sequences.set(selected.id, sequence + 1);
    read.resolve({ content: [], _meta: { "sim-stage/video": { sessionId: selected.id, streamId: streamIds.get(selected.id), sequence, active: true, frames: [{ id: sequence + 1, capturedAtUnixMs: Date.now(), ageMs: 0, data: Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0xaa, 0, 0, 1, 0x68, 0xbb, 0, 0, 0, 1, 0x65, 0xcc]).toString("base64") }] } } });
    await flush();
    const decoder = decoders.at(-1)!;
    decoder.callbacks.output({ timestamp: decoder.chunks.at(-1)!.init.timestamp, displayWidth: 956, displayHeight: 440, close() {} } as unknown as VideoFrame);
    await flush();
  };
  let mounted: ReturnType<typeof viewer.initializeViewer> | undefined;
  try {
    mounted = viewer.initializeViewer({ root: root as unknown as HTMLElement, screen: screen as unknown as HTMLImageElement, canvas: canvas as unknown as HTMLCanvasElement, frame: frame as unknown as HTMLElement, gesture: gesture as unknown as HTMLElement });
    await mounted.ready;
    await flush();
    await showLandscape();
    assert.equal(pending.length, 1, "the first device's rotation starts a coordinate refresh");
    selected = { ...current, id: "second", device: { ...current.device, id: "second", name: "Second Simulator" } };
    now = 4000;
    await viewer.scanDevices();
    await flush();
    await showLandscape();
    assert.equal(pending.length, 2, "the second device can refresh while the old device's request is pending");
    const transfer = crypto.randomUUID();
    const old = { sessionId: current.id };
    await assert.rejects(viewer.connectedCall("simulator_utilities", { operation: { type: "import", transfer } }, old), /Resume/);
    await viewer.connectedCall("simulator_utilities", { operation: { type: "cancel", transfer } }, old);
    assert.deepEqual(utilities, [{ sessionId: current.id, operation: { type: "cancel", transfer } }]);
    pending[0]!.resolve(observation(pending[0]!.session, "obsolete-coordinates", true));
    await flush();
    now = 6000;
    await showLandscape();
    assert.equal(pending.length, 2, "the old reply cannot clear the second device's pending refresh");
    assert.equal(viewer.getSnapshot().capture?.session.id, "second");
    pending[1]!.resolve(observation(pending[1]!.session, "current-coordinates", true));
    await flush();
    assert.deepEqual(viewer.getSnapshot().capture?.coordinateSpace, { width: 956, height: 440 });
  } finally {
    mounted?.dispose();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  }
});

test('video downsizing waits for sustained shrink and cancels a rebound before restarting', async () => {
  const document = Object.assign(new EventTarget(), { hidden: false, documentElement: new ViewerNode() });
  const window = Object.assign(new EventTarget(), { __SIM_STAGE_PREVIEW__: true, location: { search: '' } });
  const [root, screen, canvas, frame, gesture] = Array.from({ length: 5 }, () => new ViewerNode());
  screen.rect = { left: 0, top: 0, width: 440, height: 956 };
  const requests: number[] = [], sockets: ViewerSocket[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let id = 0, resized!: () => void, disconnected = 0;
  const replacements = {
    document, window,
    matchMedia: () => ({ matches: false }), getComputedStyle: () => ({ maxHeight: 'none' }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { constructor(callback: () => void) { resized = callback; } observe() {} disconnect() { disconnected++; } },
    VideoDecoder: class extends ViewerDecoder { static async isConfigSupported() { return { supported: false }; } },
    EncodedVideoChunk: class { constructor(readonly init: EncodedVideoChunkInit) {} },
    WebSocket: class extends ViewerSocket { constructor() { super(); sockets.push(this); } },
    setTimeout: (callback: () => void, delay: number) => { const key = ++id; timers.set(key, { callback, delay }); return key; },
    clearTimeout: (key: number) => timers.delete(key),
    fetch: async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(init.body as string);
      const result = name === 'sim_stage_status' ? { content: [], structuredContent: { devices: [current.device], sessions: [current], warnings: [] } }
        : name === 'device_capture' ? captured('still')
        : name === 'device_stream' ? (requests.push(args.maxDimension), { content: [], structuredContent: { sessionId: current.id, streamId: String(requests.length).padStart(48, '0'), url: 'ws://unused', codec: 'avc1.42E01F', format: 'h264', fps: 60 } })
        : { content: [], structuredContent: { stopped: true } };
      return { ok: true, async json() { return result; } };
    },
  };
  const previous = Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const viewer = await import('../src/viewer-controller.js');
  const flush = async () => { for (let index = 0; index < 4; index++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const shrinkTimers = () => [...timers.values()].filter(timer => timer.delay === 500);
  let mounted: ReturnType<typeof viewer.initializeViewer> | undefined;
  try {
    mounted = viewer.initializeViewer({ root: root as unknown as HTMLElement, screen: screen as unknown as HTMLImageElement, canvas: canvas as unknown as HTMLCanvasElement, frame: frame as unknown as HTMLElement, gesture: gesture as unknown as HTMLElement });
    await mounted.ready; await flush();
    assert.equal(requests[0], 960);
    screen.rect.height = 760; resized();
    assert.equal(shrinkTimers().length, 0, 'small reductions keep the current encoder');
    screen.rect.height = 560; resized();
    assert.equal(shrinkTimers().length, 1);
    screen.rect.height = 780; resized();
    assert.equal(shrinkTimers().length, 0, 'a rebound cancels pending shrink');
    screen.rect.height = 560; resized();
    const timer = [...timers].find(([, timer]) => timer.delay === 500)!;
    const down = Object.assign(new Event("pointerdown", { cancelable: true }), { pointerId: 7, button: 0, clientX: 100, clientY: 100 });
    frame.dispatchEvent(down);
    assert.equal(frame.hasPointerCapture(7), true);
    timers.delete(timer[0]); timer[1].callback(); await flush();
    assert.equal(sockets[0]!.closes, 0, "a held pointer keeps its current stream");
    frame.dispatchEvent(Object.assign(new Event("pointercancel"), { pointerId: 7 }));
    const deferred = [...timers].find(([, timer]) => timer.delay === 500)!;
    timers.delete(deferred[0]); deferred[1].callback(); await flush();
    assert.equal(sockets[0]!.closes, 1);
    assert.equal(requests.at(-1), 576);
    screen.rect = { left: 0, top: 0, width: 102, height: 224 };
    resized();
    const tiny = [...timers].find(([, timer]) => timer.delay === 500)!;
    timers.delete(tiny[0]); tiny[1].callback(); await flush();
    assert.equal(requests.at(-1), 320, 'a small inspector uses the minimum stream size instead of full resolution');
    mounted.dispose();
    assert.equal(disconnected, 1);
    assert.equal(shrinkTimers().length, 0);
  } finally {
    mounted?.dispose();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  }
});

for (const delayInput of [false, true]) test(`resize regrows independently of intrinsic canvas size (${delayInput ? 'delayed' : 'immediate'} input)`, async () => {
  const document = Object.assign(new EventTarget(), { hidden: false, documentElement: new ViewerNode() });
  const window = Object.assign(new EventTarget(), { __SIM_STAGE_PREVIEW__: true, location: { search: '' } });
  const [root, screen, canvas, frame, gesture] = Array.from({ length: 5 }, () => new ViewerNode());
  screen.rect = { left: 0, top: 0, width: 440, height: 956 };
  const requests: number[] = [], sockets: ViewerSocket[] = [];
  const decoders: ViewerDecoder[] = [];
  const inputs: Array<{ events: Array<{ type: string }>; resolve: () => void }> = [];
  let availableHeight = 956;
  canvas.rect = { ...screen.rect };
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let id = 0, resized!: () => void, disconnected = 0;
  const replacements = {
    document, window,
    matchMedia: () => ({ matches: false }), getComputedStyle: () => ({ maxWidth: '1000px', maxHeight: `${availableHeight}px` }),
    IntersectionObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { constructor(callback: () => void) { resized = callback; } observe() {} disconnect() { disconnected++; } },
    VideoDecoder: class extends ViewerDecoder { static async isConfigSupported() { return { supported: false }; } constructor(callbacks: VideoDecoderInit) { super(callbacks); decoders.push(this); } },
    EncodedVideoChunk: class { constructor(readonly init: EncodedVideoChunkInit) {} },
    WebSocket: class extends ViewerSocket { constructor() { super(); sockets.push(this); } },
    setTimeout: (callback: () => void, delay: number) => { const key = ++id; timers.set(key, { callback, delay }); return key; },
    clearTimeout: (key: number) => timers.delete(key),
    requestAnimationFrame: (callback: FrameRequestCallback) => setImmediate(() => callback(performance.now())),
    cancelAnimationFrame: (key: ReturnType<typeof setImmediate>) => clearImmediate(key),
    fetch: async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(init.body as string);
      if (name === 'device_input') await new Promise<void>(resolve => { inputs.push({ events: args.events, resolve }); if (!delayInput) resolve(); });
      const result = name === 'sim_stage_status' ? { content: [], structuredContent: { devices: [current.device], sessions: [current], warnings: [] } }
        : name === 'device_input' ? { content: [], structuredContent: { delivered: args.events.length } }
        : name === 'device_capture' ? captured('still')
        : name === 'device_stream' ? (requests.push(args.maxDimension), { content: [], structuredContent: { sessionId: current.id, streamId: String(requests.length).padStart(48, '0'), url: 'ws://unused', codec: 'avc1.42E01F', format: 'h264', fps: 60, resizable: true } })
        : name === 'device_stream_resize' ? (requests.push(args.maxDimension), { content: [], structuredContent: { accepted: true } })
        : { content: [], structuredContent: { stopped: true } };
      return { ok: true, async json() { return result; } };
    },
  };
  const previous = Object.keys(replacements).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(replacements)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const viewer = await import('../src/viewer-controller.js');
  const flush = async () => { for (let index = 0; index < 4; index++) await new Promise<void>(resolve => setImmediate(resolve)); };
  const shrinkTimers = () => [...timers.values()].filter(timer => timer.delay === 500);
  let mounted: ReturnType<typeof viewer.initializeViewer> | undefined;
  try {
    mounted = viewer.initializeViewer({ root: root as unknown as HTMLElement, screen: screen as unknown as HTMLImageElement, canvas: canvas as unknown as HTMLCanvasElement, frame: frame as unknown as HTMLElement, gesture: gesture as unknown as HTMLElement });
    await mounted.ready; await flush();
    assert.equal(requests[0], 960);
    sockets[0]!.sendFrame('h264'); await flush();
    const decoder = decoders[0]!;
    decoder.callbacks.output({ timestamp: decoder.chunks.at(-1)!.init.timestamp, displayWidth: 440, displayHeight: 956, close() {} } as unknown as VideoFrame);
    await flush();
    assert.equal(viewer.getSnapshot().liveInput, true);
    availableHeight = 560; screen.rect.height = 560; resized();
    const fireResize = async () => {
      const timer = [...timers].find(([, timer]) => timer.delay === 500)!;
      assert.ok(timer, 'resize retry remains scheduled');
      timers.delete(timer[0]); timer[1].callback(); await flush();
    };
    frame.dispatchEvent(Object.assign(new Event('pointerdown', { cancelable: true }), { pointerId: 7, button: 0, clientX: 100, clientY: 100 }));
    await flush();
    assert.equal(inputs.length, 1);
    frame.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 7, clientX: 150, clientY: 150 }));
    frame.dispatchEvent(Object.assign(new Event('pointerup'), { pointerId: 7, clientX: 150, clientY: 150 }));
    assert.equal(frame.hasPointerCapture(7), false);
    if (delayInput) {
      await fireResize();
      assert.equal(sockets[0]!.closes, 0, 'released pointer still has an in-flight down and queued move/up');
      inputs[0]!.resolve(); await flush();
      assert.deepEqual(inputs[1]!.events.map(event => event.type), ['move', 'up']);
      await fireResize();
      assert.deepEqual(requests, [960], 'the final batch must complete before resizing');
      inputs[1]!.resolve();
    }
    await flush();
    await fireResize();
    assert.equal(sockets[0]!.closes, 0);
    assert.equal(viewer.getSnapshot().liveInput, true, 'resizing does not suspend input');
    assert.equal(requests.at(-1), 576);
    // Model the smaller decoded canvas. Its intrinsic rectangle stays small
    // while the available stage grows, as it does at 1x DPR in a real browser.
    canvas.width = 256; canvas.height = 576;
    availableHeight = 956; resized();
    assert.equal(screen.rect.height, 560);
    await fireResize();
    assert.equal(requests.at(-1), 960, 'regrowth is measured from available CSS limits, independently of the small canvas');
    assert.equal(sockets.length, 1, 'resizing reuses the original connection');
    mounted.dispose();
    assert.equal(disconnected, 1);
    assert.equal(shrinkTimers().length, 0);
  } finally {
    mounted?.dispose();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  }
});
