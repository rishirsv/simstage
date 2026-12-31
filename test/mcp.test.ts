import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { callHubTool, captureResult, createHubServer, DATA_META_KEY, HIERARCHY_META_KEY, UI_URI, type Hub } from "../src/mcp.js";
import type { Capture, Device, Session } from "../src/shared.js";
import { SessionExpiredError } from "../src/apple.js";
import { DeviceConflictError } from "../src/session-registry.js";

const session: Session = { id: "16764887-9da3-43ed-85d4-a372838d5a70", device: { id: "simulator-one", name: "Test iPhone", kind: "simulator", platform: "iOS", runtime: "iOS 27", state: "Booted", available: true }, accessibilityEnabled: true };
function frame(enabled = true): Capture {
  return { session: { ...session, accessibilityEnabled: enabled }, capturedAt: "2026-09-23T10:00:00.000Z", screenshot: { mimeType: "image/png", data: "screen-base64", width: 1170, height: 2532 }, coordinateSpace: { width: 390, height: 844 }, ...(enabled ? { hierarchy: "Window {{0, 0}, {390, 844}}" } : {}) };
}
const created: Device = { id: "6F0C1B2A-0000-4000-8000-000000000001", name: "iPhone 17 Pro (Sim Stage)", kind: "simulator", platform: "iOS", runtime: "iOS 27.2", state: "Shutdown", available: true, createdByHub: true };
function fakeHub(): { hub: Hub; calls: unknown[] } {
  const calls: unknown[] = [];
  const hub: Hub = {
    async status() { return { devices: [session.device], sessions: [], warnings: [] }; },
    async connect(id, options) { calls.push(["connect", id, ...(options && Object.keys(options).length ? [options] : [])]); return { ...session, origin: "new" as const, observation: frame() }; },
    async createSimulator(options) { calls.push(["createSimulator", options]); return created; },
    async claimSimulator(id) { calls.push(["claimSimulator", id]); return { ...created, id, ownedByInstance: true }; },
    async deleteSimulator(id) { calls.push(["deleteSimulator", id]); return { ...created, id }; },
    async capture(id, options) { calls.push(["capture", id, options]); return frame(options?.accessibilityEnabled ?? true); },
    async frame(id) { calls.push(["frame", id]); return { ...frame(false), screenshot: { mimeType: "image/jpeg", data: "frame-base64", width: 644, height: 1400 } }; },
    async stream(id, format = "h264", maxDimension) { calls.push(["stream", id, format, ...(maxDimension ? [maxDimension] : [])]); return { sessionId: id, streamId: "a".repeat(48), url: "ws://127.0.0.1:5555/video/test", format, codec: format === "hevc" ? "hev1.1.6.L150.B0" : "avc1.42E01F", fps: 60 }; },
    async streamRead(id, streamId) { calls.push(["streamRead", id, streamId]); return { sessionId: id, streamId, sequence: 0, frames: [{ id: 1, capturedAtUnixMs: 0, ageMs: 0, data: "encoded-video-frame" }], active: true }; },
    async streamStop(id, streamId) { calls.push(["streamStop", id, streamId]); },
    streamResize(id, streamId, size) { calls.push(["streamResize", id, streamId, size]); return true; },
    async keyboard(id, input) { calls.push(["keyboard", id, input]); return input.type === "getClipboard" ? "Probe text" : undefined; },
    async utilities(id, operation) { calls.push(["utilities", id, operation]); return {}; },
    async input(id, events) { calls.push(["input", id, events]); },
    async action(id, action, options) { calls.push(["action", id, action, options]); return frame(); },
    async settings(id, settings, options) { calls.push(["settings", id, settings, ...(options ? [options] : [])]); return frame(); },
    async disconnect(id) { calls.push(["disconnect", id]); },
    async close() {},
  };
  return { hub, calls };
}

test("capture gives the model text and one image, and the viewer its state in _meta without image bytes", () => {
  const result = captureResult(frame());
  assert.equal(result.content.filter(item => item.type === "image").length, 1);
  // Codex shows models only structuredContent when present, which would hide the elements and image.
  assert.equal(result.structuredContent, undefined);
  const state = result._meta?.[DATA_META_KEY] as Record<string, unknown>;
  assert.equal(JSON.stringify(state).includes("screen-base64"), false);
  assert.deepEqual(state.coordinateSpace, { width: 390, height: 844 });
});

test("video requests validate and route HEVC while older requests retain H.264", async () => {
  const { hub, calls } = fakeHub();
  assert.equal((await callHubTool(hub, "device_stream", { sessionId: session.id, codec: "hevc" })).structuredContent?.format, "hevc");
  assert.equal((await callHubTool(hub, "device_stream", { sessionId: session.id })).structuredContent?.format, "h264");
  assert.equal((await callHubTool(hub, "device_stream", { sessionId: session.id, codec: "unknown" })).isError, true);
  await callHubTool(hub, "device_stream", { sessionId: session.id, codec: "hevc", maxDimension: 1600 });
  assert.equal((await callHubTool(hub, "device_stream", { sessionId: session.id, maxDimension: 12 })).isError, true);
  assert.deepEqual(calls, [["stream", session.id, "hevc"], ["stream", session.id, "h264"], ["stream", session.id, "hevc", 1600]]);
});

test("live input accepts bounded touch and Home events in frame fractions only", async () => {
  const { hub, calls } = fakeHub();
  const events = [{ type: "down", x: 0.25, y: 0.5 }, { type: "move", x: 0.3, y: 0.5, dt: 16 }, { type: "up", x: 0.3, y: 0.5, dt: 16 }, { type: "home" }];
  assert.deepEqual((await callHubTool(hub, "device_input", { sessionId: session.id, events })).structuredContent, { delivered: 4 });
  assert.deepEqual(calls, [["input", session.id, events.map(event => ({ dt: 0, ...event }))]]);
  calls.length = 0;
  for (const invalid of [[], [{ type: "down", x: 1.5, y: 0.5 }], [{ type: "move", x: 0.5 }], [{ type: "home", dt: 5000 }], [{ type: "shell", command: "ls" }], Array.from({ length: 65 }, () => ({ type: "home" }))]) {
    assert.equal((await callHubTool(hub, "device_input", { sessionId: session.id, events: invalid })).isError, true);
  }
  assert.deepEqual(calls, []);
});

test("model text lists elements while the raw hierarchy travels only in _meta for the viewer", () => {
  const capture: Capture = { ...frame(), screenshot: { mimeType: "image/jpeg", data: "x", width: 390, height: 844 }, bundleId: "com.apple.Preferences", snapshot: 4,
    elements: [{ ref: "e1", role: "Button", label: "General", identifier: "com.apple.settings.general", frame: { x: 16, y: 380, width: 370, height: 52 }, point: { x: 201, y: 406.3 } }] };
  const result = captureResult(capture);
  const text = (result.content[0] as { text: string }).text;
  assert.match(text, /App: com\.apple\.Preferences/);
  assert.match(text, /Screenshot pixels match tap coordinates/);
  assert.match(text, /Snapshot: 4[\s\S]*Refs require snapshot/);
  assert.match(text, /^e1 Button "General" id="com\.apple\.settings\.general" @201,406\.3 370×52$/m);
  assert.equal(text.includes("Window {{"), false);
  const state = result._meta?.[DATA_META_KEY] as Record<string, unknown>;
  assert.equal(state.hierarchy, undefined);
  assert.equal(JSON.stringify(state).includes("General"), false);
  assert.equal(result._meta?.[HIERARCHY_META_KEY], capture.hierarchy);
  assert.match((captureResult(frame()).content[0] as { text: string }).text, /1170×2532 px\. Scale positions to screen points/);
  assert.match((captureResult({ ...capture, settings: { appearance: "dark", textSize: "large", reduceMotion: false } }).content[0] as { text: string }).text, /Settings: appearance dark, textSize large, reduceMotion false\./);
  assert.equal((captureResult(frame()).content[0] as { text: string }).text.includes("Settings:"), false);
  assert.match((captureResult(frame(false)).content[0] as { text: string }).text, /elements are hidden/);
});

test("secure field values stay out of both model text and viewer metadata", () => {
  const secret = "sample-secret-marker";
  const hierarchy = `SecureTextField, {{10.0, 10.0}, {200.0, 40.0}}, label: 'Password', value: '${secret}', hitPoint: {110.0, 30.0}`;
  const capture: Capture = { ...frame(), hierarchy, elements: [{ ref: "e1", role: "SecureTextField", label: "Password", value: secret, frame: { x: 10, y: 10, width: 200, height: 40 }, point: { x: 110, y: 30 } }] };
  const result = captureResult(capture);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.match(JSON.stringify(result), /Password/);
  assert.match(JSON.stringify(result), /redacted/);
});

test("session tools explain to the model how each session was obtained and keep viewer data in _meta", async () => {
  const { hub, calls } = fakeHub();
  const connected = await callHubTool(hub, "device_connect", { deviceId: "simulator-one" });
  const text = (connected.content[0] as { text: string }).text;
  assert.match(text, new RegExp(`Connected to Test iPhone \\(simulator, iOS 27\\)\\. Session ID: ${session.id}\\..*viewer now shows this device`));
  assert.equal(text.split(session.id).length - 1, 1, "the session ID only appears in the connection heading");
  const data = connected._meta?.[DATA_META_KEY] as Session & { observation: Capture };
  assert.equal(data.id, session.id);
  assert.deepEqual(data.observation.coordinateSpace, frame().coordinateSpace);
  assert.equal(data.observation.screenshot?.data, undefined, "image bytes stay out of connection metadata");
  assert.equal(connected._meta?.[HIERARCHY_META_KEY], frame().hierarchy);
  assert.equal(connected.content.filter(item => item.type === "image").length, 1);
  await callHubTool(hub, "device_connect", { deviceId: "simulator-one", takeOver: true });
  const createdResult = await callHubTool(hub, "simulator_create", { deviceType: "iPhone 17 Pro" });
  assert.match((createdResult.content[0] as { text: string }).text, /^Created iPhone 17 Pro \(Sim Stage\) \(iOS 27\.2\), id 6F0C1B2A.*simulator_delete removes it.*Connected to/);
  await callHubTool(hub, "simulator_create", { cloneFrom: "simulator-one", connect: false });
  assert.equal((await callHubTool(hub, "simulator_create", { deviceType: "iPhone 17 Pro", cloneFrom: "simulator-one" })).isError, true);
  assert.equal((await callHubTool(hub, "simulator_create", {})).isError, true);
  assert.match(((await callHubTool(hub, "simulator_delete", { deviceId: created.id })).content[0] as { text: string }).text, /^Deleted iPhone 17 Pro/);
  assert.deepEqual(calls, [
    ["connect", "simulator-one"],
    ["connect", "simulator-one", { takeOver: true }],
    ["createSimulator", { deviceType: "iPhone 17 Pro" }],
    ["connect", created.id],
    ["createSimulator", { cloneFrom: "simulator-one" }],
    ["deleteSimulator", created.id],
  ]);
});

test("a text-only result says the screenshot was left out and how to request it", () => {
  const { screenshot: _screenshot, ...textOnly } = frame();
  const capture: Capture = { ...textOnly, elements: [{ ref: "e1", role: "Button", label: "General", frame: { x: 16, y: 380, width: 370, height: 52 }, point: { x: 201, y: 406 } }] };
  const result = captureResult(capture);
  assert.deepEqual(result.content.map(item => item.type), ["text"]);
  assert.equal((result._meta?.[DATA_META_KEY] as Record<string, unknown>).screenshot, undefined);
  assert.match((result.content[0] as { text: string }).text, /No screenshot.*screenshot: "always"/);
});

test("disabling the hierarchy passes the view preference through and omits tree data from the result", async () => {
  const { hub, calls } = fakeHub();
  const result = await callHubTool(hub, "device_capture", { sessionId: session.id, accessibilityEnabled: false });
  assert.deepEqual(calls, [["capture", session.id, { accessibilityEnabled: false, screenshot: "auto" }]]);
  assert.equal(result._meta?.[HIERARCHY_META_KEY], undefined);
  assert.equal((result._meta?.[DATA_META_KEY] as Record<string, unknown>).hierarchy, undefined);
  assert.equal(JSON.stringify(result.content).includes("Window"), false);
  await callHubTool(hub, "device_capture", { sessionId: session.id, accessibilityEnabled: false, updateAccessibilityPreference: false, resolution: "full", screenshot: "always" });
  assert.deepEqual(calls.at(-1), ["capture", session.id, { accessibilityEnabled: false, updateAccessibilityPreference: false, resolution: "full", screenshot: "always" }]);
});

test("embedded native video batches stay in app metadata and stop is scoped", async () => {
  const { hub, calls } = fakeHub();
  const streamId = "a".repeat(48);
  const result = await callHubTool(hub, "device_stream_read", { sessionId: session.id, streamId });
  assert.deepEqual(result._meta?.["sim-stage/video"], { sessionId: session.id, streamId, sequence: 0, frames: [{ id: 1, capturedAtUnixMs: 0, ageMs: 0, data: "encoded-video-frame" }], active: true });
  assert.equal(JSON.stringify(result.content).includes("encoded-video-frame"), false);
  assert.equal(result.structuredContent, undefined);
  assert.equal((await callHubTool(hub, "device_stream_resize", { sessionId: session.id, streamId, maxDimension: 768 })).structuredContent?.accepted, true);
  assert.equal((await callHubTool(hub, "device_stream_stop", { sessionId: session.id, streamId })).isError, undefined);
  assert.deepEqual(calls, [["streamRead", session.id, streamId], ["streamResize", session.id, streamId, 768], ["streamStop", session.id, streamId]]);
  calls.length = 0;
  assert.equal((await callHubTool(hub, "device_stream_read", { sessionId: session.id, streamId: "invalid" })).isError, true);
  assert.deepEqual(calls, []);
});

test("an embedded viewer can open and read in one request without exposing video or leaking a failed stream", async () => {
  const { hub, calls } = fakeHub();
  const args = { sessionId: session.id, initialBatch: true };
  const result = await callHubTool(hub, "device_stream", args);
  const streamId = result.structuredContent?.streamId;
  assert.deepEqual(calls, [["stream", session.id, "h264"], ["streamRead", session.id, streamId]]);
  assert.match(JSON.stringify(result._meta?.["sim-stage/video"]), /encoded-video-frame/);
  assert.doesNotMatch(JSON.stringify([result.content, result.structuredContent]), /encoded-video-frame/);

  hub.streamRead = async () => { throw new Error("Encoder failed"); };
  const failed = await callHubTool(hub, "device_stream", args);
  assert.equal(failed.isError, true);
  assert.deepEqual(failed.content, [{ type: "text", text: "Encoder failed" }]);
  assert.deepEqual(calls.at(-1), ["streamStop", session.id, streamId]);
});

test("cancelling a bundled stream read releases the unpublished relay", async () => {
  const { hub, calls } = fakeHub();
  const request = new AbortController();
  const read = hub.streamRead;
  hub.streamRead = async (id, streamId) => {
    const batch = await read(id, streamId);
    request.abort();
    return batch;
  };
  const result = await callHubTool(hub, "device_stream", { sessionId: session.id, initialBatch: true }, request.signal);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  assert.deepEqual(calls.at(-1), ["streamStop", session.id, "a".repeat(48)]);
});

test("invalid or arbitrary device commands are rejected before calling Apple", async () => {
  const { hub, calls } = fakeHub();
  for (const args of [
    { sessionId: session.id, action: { type: "shell", command: "open /etc/passwd" } },
    { sessionId: session.id, action: { type: "tap", x: -10, y: 20 } },
    { sessionId: session.id, action: { type: "tap", element: { ref: "button-3" } } },
    { sessionId: session.id, action: { type: "launchApp", bundleId: "com.apple.x; rm -rf" } },
    { sessionId: session.id, action: { type: "launchApp", name: "Safari", bundleId: "dev.other" } },
    { sessionId: session.id, action: { type: "launchApp", name: "  " } },
    { sessionId: session.id, action: { type: "launchApp" } },
    ...["file:///tmp/private", "javascript:alert(1)", "data:text/html,hello", "https://user:pass@example.com/"].map(url => ({ sessionId: session.id, action: { type: "openURL", url } })),
    { sessionId: "untrusted-secret-key", action: { type: "tap", x: 10, y: 20 } },
  ]) assert.equal((await callHubTool(hub, "device_action", args)).isError, true);
  assert.deepEqual(calls, []);
});

test("empty settings and unknown tools cannot invoke device operations", async () => {
  const { hub, calls } = fakeHub();
  assert.equal((await callHubTool(hub, "device_settings", { sessionId: session.id, settings: {} })).isError, true);
  assert.equal((await callHubTool(hub, "DeviceInteractionSynthesize", {})).isError, true);
  assert.deepEqual(calls, []);
});

test("simulator computer tools preserve viewer preferences and route scoped actions", async () => {
  const { hub, calls } = fakeHub();
  await callHubTool(hub, "simulator_get_state", { sessionId: session.id });
  await callHubTool(hub, "simulator_screenshot", { sessionId: session.id });
  const clicked = await callHubTool(hub, "simulator_click", { sessionId: session.id, target: 3, snapshot: 7 });
  assert.equal(clicked.isError, undefined);
  assert.deepEqual(calls, [
    ["capture", session.id, { simulatorOnly: true, accessibilityEnabled: true, updateAccessibilityPreference: false, screenshot: "auto" }],
    ["capture", session.id, { simulatorOnly: true, accessibilityEnabled: false, updateAccessibilityPreference: false, screenshot: "always" }],
    ["action", session.id, { type: "tap", element: { ref: "e3" }, clickCount: 1 }, { simulatorOnly: true, accessibilityEnabled: true, screenshot: "auto", snapshot: 7 }],
  ]);
  calls.length = 0;
  assert.equal((await callHubTool(hub, "simulator_click", { sessionId: session.id, target: 3 })).isError, true);
  assert.equal((await callHubTool(hub, "simulator_press_key", { sessionId: session.id, key: "super+c" })).isError, true);
  assert.deepEqual(calls, []);
});

test("searching visible content keeps the full screen snapshot and refs without exposing secure values", async () => {
  const { hub, calls } = fakeHub();
  const geometry = { frame: { x: 10, y: 10, width: 300, height: 40 }, point: { x: 160, y: 30 } };
  const sample: Capture = { ...frame(), snapshot: 42, elements: [
    { ...geometry, ref: "e1", role: "Button", label: "Dismiss" },
    { ...geometry, ref: "e2", role: "SecureTextField", label: "Password", value: "unique secret" },
    { ...geometry, ref: "e3", role: "StaticText", label: "İstanbul ".repeat(40) + "Light [A+b]" + " End".repeat(100) },
    { ...geometry, ref: "e4", role: "Link", label: "Details [A+b]" },
  ] };
  hub.capture = async () => sample;
  const search = (query?: string) => callHubTool(hub, "simulator_get_state", { sessionId: session.id, query, screenshot: "always" });
  const full = await search();
  const found = await search("  [a+B] ");
  assert.deepEqual(found._meta, full._meta);
  assert.deepEqual(found.content[1], full.content[1]);
  const text = (found.content[0] as { text: string }).text;
  assert.match(text, /Snapshot: 42/);
  assert.match(text, /2 of 4 visible/);
  assert.match(text, /e3.*Light \[A\+b\]/);
  assert.match(text, /e4.*Details \[A\+b\]/);
  assert.doesNotMatch(text, /Dismiss|Password|End End End End End End/);
  const miss = await search("unique secret");
  assert.match((miss.content[0] as { text: string }).text, /0 of 4 visible/);
  assert.equal((await search("  ")).isError, true);
  assert.deepEqual(calls, []);
});

test("expired session results give the app a precise reconnect signal for the affected session", async () => {
  const { hub } = fakeHub();
  hub.capture = async () => { throw new SessionExpiredError(); };
  const result = await callHubTool(hub, "device_capture", { sessionId: session.id });
  assert.equal(result.isError, true);
  assert.deepEqual(result._meta, { errorCode: "SESSION_EXPIRED", sessionId: session.id });
});

test("busy-device results carry explicit choices and sharing and ownership recovery reach the hub", async () => {
  const { hub, calls } = fakeHub();
  const connect = hub.connect;
  hub.connect = async (id, options) => {
    if (!options?.share) throw new DeviceConflictError("DEVICE_BUSY", id, "Device in use", [{ id: "other", label: "Other worktree" }]);
    return connect(id, options);
  };
  const refused = await callHubTool(hub, "device_connect", { deviceId: session.device.id });
  assert.equal(refused.isError, true);
  assert.deepEqual(refused._meta, { errorCode: "DEVICE_BUSY", deviceId: session.device.id, owners: [{ id: "other", label: "Other worktree" }], choices: ["choose-device", "create-simulator", "share-control"] });
  assert.deepEqual(calls, []);
  assert.equal((await callHubTool(hub, "device_connect", { deviceId: session.device.id, share: true })).isError, undefined);
  assert.equal((await callHubTool(hub, "simulator_claim", { deviceId: created.id })).isError, undefined);
  assert.deepEqual(calls, [["connect", session.device.id, { share: true }], ["claimSimulator", created.id]]);
  hub.deleteSimulator = async id => { throw new DeviceConflictError("DEVICE_BUSY", id, "Still held"); };
  assert.equal((await callHubTool(hub, "simulator_delete", { deviceId: created.id }))._meta?.choices, undefined, "a cleanup conflict must never offer shared control as a fix");
});

test("MCP discovery advertises native host entrypoints and opening accepts empty arguments", async () => {
  const { hub } = fakeHub();
  const server = createHubServer(hub, new URL("../packages/sim-stage-mcp/dist/", import.meta.url));
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    function checkArrayItems(schema: unknown) {
      if (!schema || typeof schema !== "object") return;
      const value = schema as Record<string, unknown>;
      if (value.type === "array") assert.equal(Array.isArray(value.items), false, "Codex tool schemas require homogeneous object-valued items");
      for (const child of Object.values(value)) {
        if (Array.isArray(child)) child.forEach(checkArrayItems);
        else checkArrayItems(child);
      }
    }
    tools.forEach(tool => checkArrayItems(tool.inputSchema));
    const opening = tools.find(tool => tool.name === "open_sim_stage")!;
    assert.deepEqual((opening._meta?.["openai/ui"] as Record<string, unknown>).entrypoints, [{ type: "global" }, { type: "thread" }]);
    assert.equal((opening._meta?.ui as Record<string, unknown>).resourceUri, UI_URI);
    assert.equal(tools.some(tool => tool.name.startsWith("DeviceInteraction")), false);
    const streaming = tools.find(tool => tool.name === "device_frame")!;
    const apps = tools.find(tool => tool.name === "simulator_apps")!;
    assert.equal(apps.annotations?.readOnlyHint, true);
    assert.deepEqual((apps._meta?.ui as Record<string, unknown>).visibility, ["app", "model"]);
    assert.equal(tools.find(tool => tool.name === "device_action")!.annotations?.openWorldHint, true);
    assert.deepEqual((streaming._meta?.ui as Record<string, unknown>).visibility, ["app"]);
    assert.deepEqual((tools.find(tool => tool.name === "device_stream")!._meta?.ui as Record<string, unknown>).visibility, ["app"]);
    for (const name of ["device_stream_read", "device_stream_resize", "device_stream_stop", "device_input", "device_keyboard", "simulator_utilities"]) {
      assert.deepEqual((tools.find(tool => tool.name === name)!._meta?.ui as Record<string, unknown>).visibility, ["app"]);
    }
    const resource = await client.readResource({ uri: UI_URI });
    assert.deepEqual(resource.contents[0]._meta?.ui, {
      prefersBorder: false,
      permissions: { clipboardWrite: {} },
      csp: { connectDomains: [], resourceDomains: [], frameDomains: [] },
    });
    for (const name of ["device_capture", "device_connect", "simulator_scroll"]) {
      const tool = tools.find(tool => tool.name === name)!;
      assert.equal(tool.annotations?.readOnlyHint, false);
      assert.equal(tool.annotations?.destructiveHint, true);
      assert.equal(tool.annotations?.openWorldHint, name === "simulator_scroll");
    }
    assert.deepEqual((tools.find(tool => tool.name === "device_capture")!._meta?.ui as Record<string, unknown>).visibility, ["app", "model"]);
    for (const name of ["simulator_get_state", "simulator_screenshot", "simulator_click", "simulator_drag", "simulator_scroll", "simulator_type_text", "simulator_press_key"]) {
      const tool = tools.find(tool => tool.name === name)!;
      assert.ok(tool, `${name} is available through MCP`);
      assert.deepEqual((tool._meta?.ui as Record<string, unknown>).visibility, ["app", "model"]);
    }
    for (const name of ["simulator_create", "simulator_delete", "device_connect"]) {
      assert.deepEqual((tools.find(tool => tool.name === name)!._meta?.ui as Record<string, unknown>).visibility, ["app", "model"]);
    }
    const result = await client.callTool({ name: "open_sim_stage", arguments: {} });
    assert.equal(result.structuredContent, undefined, "Codex would show models only structured content");
    assert.deepEqual(result._meta?.[DATA_META_KEY], { devices: [session.device], sessions: [], warnings: [] });
  } finally { await client.close(); await server.close(); }
});


test("device ref actions require and forward snapshots, while settings can refresh without mutation", async () => {
  const { hub, calls } = fakeHub();
  const action = { type: "tap", element: { ref: "e1" } };
  assert.equal((await callHubTool(hub, "device_action", { sessionId: session.id, action })).isError, true);
  assert.deepEqual(calls, []);
  await callHubTool(hub, "device_action", { sessionId: session.id, snapshot: 3, action, settle: false });
  await callHubTool(hub, "device_settings", { sessionId: session.id });
  assert.deepEqual(calls, [
    ["action", session.id, action, { screenshot: "auto", snapshot: 3, settle: false }],
    ["settings", session.id, undefined, { screenshot: "auto" }],
  ]);
});
