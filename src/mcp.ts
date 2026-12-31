import { readFile } from "node:fs/promises";
import sidebarIcon from "../plugins/sim-stage/assets/sidebar.svg" with { type: "text" };
import { version } from "./version.js";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema, type CallToolResult, type Icon, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { OpenAIUiToolMetadata, OpenAIUiResourceMetadata } from "@openai/mcp-extensions/server";
import type { AppleHub } from "./apple.js";
import { DeviceConflictError } from './session-registry.js';
import { SessionExpiredError } from "./apple.js";
import { formatElement, redactSecureFieldValues } from "./elements.js";
import { actionSchema, DATA_META_KEY, HIERARCHY_META_KEY, liveInputSchema, maxStreamDimension, minStreamDimension, settingsSchema, type Capture, type CaptureState, type ConnectedSession, type Device, type HubState } from "./shared.js";
import { keyboardInputSchema } from "./keyboard-schema.js";
import { deviceOperationSchema } from "./device-ops-shared.js";
import { computerAction, computerInputs, screenshotOption, type ComputerToolName } from "./computer.js";
export { DATA_META_KEY, HIERARCHY_META_KEY };

export const UI_URI = "ui://sim-stage/viewer";
const icons: Icon[] = (["light", "dark"] as const).map(theme => ({
  src: `data:image/svg+xml;base64,${Buffer.from(sidebarIcon).toString("base64")}`,
  mimeType: "image/svg+xml", sizes: ["any"], theme,
}));
export type Hub = Pick<AppleHub, "status" | "connect" | "capture" | "frame" | "stream" | "streamRead" | "streamResize" | "streamStop" | "input" | "keyboard" | "utilities" | "action" | "settings" | "disconnect" | "createSimulator" | "deleteSimulator" | "claimSimulator" | "close">;
const deviceId = z.string().min(1).max(200);
const sessionId = z.string().uuid();
const streamId = z.string().regex(/^[a-f0-9]{48}$/);
const dimension = z.number().int().min(minStreamDimension).max(maxStreamDimension);
const resolution = z.enum(["points", "full"]).optional().describe("Image size. Leave unset: the default sizes the screenshot in logical points so image pixels equal tap coordinates.");
export const toolInputs = {
  ...computerInputs,
  open_sim_stage: z.object({}),
  sim_stage_preferences: z.object({}),
  sim_stage_status: z.object({}),
  device_connect: z.object({
    deviceId,
    share: z.boolean().optional().describe("Explicitly share control of a device held by another Sim Stage instance. Both can send input. Defaults to refusing a busy device."),
    takeOver: z.boolean().optional().describe("Join a session another tool holds on this device. Ask the user first. Sharing a live Sim Stage instance also requires share: true."),
  }),
  simulator_create: z.object({
    deviceType: z.string().min(1).max(200).optional().describe("Simulator type such as \"iPhone 17 Pro\" or \"iPad Air 13-inch (M4)\"; an unknown name lists the choices."),
    runtime: z.string().min(1).max(100).optional().describe("Runtime such as \"iOS 27.2\" or \"iOS 27\"; the newest that supports the type when unset."),
    cloneFrom: deviceId.optional().describe("ID of a shut-down simulator to copy with its apps and data, instead of deviceType."),
    name: z.string().min(1).max(100).optional().describe("Name for the new simulator; defaults to the type with \"(Sim Stage)\"."),
    connect: z.boolean().default(true).describe("Boot the simulator and open a session (default true)."),
  }).refine(value => Boolean(value.deviceType) !== Boolean(value.cloneFrom), "Choose either deviceType or cloneFrom."),
  simulator_delete: z.object({ deviceId, requireDisconnected: z.boolean().optional().describe("Refuse deletion if any local session is connected.") }),
  simulator_claim: z.object({ deviceId }),
  device_capture: z.object({ sessionId, background: z.boolean().optional(), accessibilityEnabled: z.boolean().optional(), updateAccessibilityPreference: z.boolean().optional().describe("Set false for a one-off capture without changing the viewer's accessibility preference."), resolution, screenshot: screenshotOption }),
  device_frame: z.object({ sessionId }),
  device_stream: z.object({ sessionId, codec: z.enum(["hevc", "h264"]).default("h264"), maxDimension: dimension.optional().describe("Longest encoded edge in pixels, limited by simulator resolution."), initialBatch: z.boolean().optional() }),
  device_stream_read: z.object({ sessionId, streamId, recover: z.boolean().optional() }),
  device_stream_resize: z.object({ sessionId, streamId, maxDimension: dimension }),
  device_stream_stop: z.object({ sessionId, streamId }),
  device_keyboard: z.object({ sessionId, streamId: streamId.optional(), input: keyboardInputSchema }),
  simulator_utilities: z.object({ sessionId, operation: deviceOperationSchema }),
  device_input: z.object({ sessionId, streamId: streamId.optional(), sequence: z.int().positive().optional(), events: z.array(liveInputSchema).min(1).max(64) }),
  device_action: z.object({ sessionId, snapshot: z.number().int().positive().optional().describe("Snapshot from the current observation; required for element refs."), action: actionSchema, settle: z.boolean().optional().describe("Wait for animations to finish before observing (default true)."), resolution, screenshot: screenshotOption }).refine(value => !("element" in value.action && value.action.element?.ref) || value.snapshot !== undefined, "Element refs require the snapshot from the current observation."),
  device_settings: z.object({ sessionId, resolution, screenshot: screenshotOption, settings: settingsSchema.refine(value => Object.values(value).some(item => item !== undefined), "Choose at least one setting.").optional() }),
  device_disconnect: z.object({ sessionId }),
};
export type ToolName = keyof typeof toolInputs;

/** A compact, agent-readable description of the screen. The raw hierarchy stays out of model context. */
export function describeCapture(capture: Capture): string {
  const { session, coordinateSpace, screenshot } = capture;
  const lines = [
    `${session.device.name} (${session.device.kind}, ${session.device.runtime}) · session ${session.id}`,
    [capture.bundleId && `App: ${capture.bundleId}`, `Screen: ${coordinateSpace.width}×${coordinateSpace.height} pt`, capture.deviceOrientation && capture.deviceOrientation !== "Unknown" && `Orientation: ${capture.deviceOrientation}`, capture.snapshot !== undefined && `Snapshot: ${capture.snapshot}`].filter(Boolean).join(" · "),
  ];
  if (capture.settled === false) lines.push("The screen may still be changing. Check the current state before the next action.");
  if (capture.settings && Object.keys(capture.settings).length) {
    lines.push(`Settings: ${Object.entries(capture.settings).map(([name, value]) => `${name} ${value}`).join(", ")}. Restore changed settings when finished.`);
  }
  if (!screenshot) {
    lines.push(capture.elements?.length
      ? "No screenshot attached; the elements below describe the screen. Pass screenshot: \"always\" to check visual details such as layout, color or images."
      : "No screenshot attached.");
  } else if (screenshot.width === Math.round(coordinateSpace.width) && screenshot.height === Math.round(coordinateSpace.height)) {
    lines.push("Screenshot pixels are logical points: a pixel position in the image is a tap coordinate.");
  } else {
    lines.push(`Screenshot is ${screenshot.width}×${screenshot.height} px; scale positions to the ${coordinateSpace.width}×${coordinateSpace.height} pt coordinate space before tapping.`);
  }
  if (capture.elements) {
    lines.push("", capture.elements.length
      ? `Elements (${capture.elements.length}). Act on one with device_action, include the Snapshot value, e.g. action {"type":"tap","element":{"ref":"e1"}}; "@ x,y" is its tap point, followed by its size in points:`
      : "No accessibility elements reported for this screen; use screenshot coordinates.");
    lines.push(...capture.elements.map(formatElement));
  } else {
    lines.push("", "Accessibility elements are hidden. Capture with accessibilityEnabled: true to target elements by ref or label.");
  }
  return lines.join("\n");
}

export function captureResult(capture: Capture): CallToolResult {
  const { screenshot, elements: _elements, hierarchy, ...rest } = capture;
  const state: CaptureState = { ...rest, ...(screenshot ? { screenshot: { mimeType: screenshot.mimeType, width: screenshot.width, height: screenshot.height } } : {}) };
  return {
    content: [{ type: "text", text: describeCapture(capture) }, ...(screenshot ? [{ type: "image" as const, data: screenshot.data, mimeType: screenshot.mimeType }] : [])],
    // The viewer shows the raw tree; keeping it in _meta keeps it out of model context.
    _meta: { [DATA_META_KEY]: state, ...(hierarchy !== undefined ? { [HIERARCHY_META_KEY]: redactSecureFieldValues(hierarchy) } : {}) },
  };
}
/** For app-only tools, which the model never calls. */
function dataResult(data: object): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data as Record<string, unknown> };
}
/** The model reads the text; the viewer reads the data. */
function textResult(text: string, data: object): CallToolResult {
  return { content: [{ type: "text", text }], _meta: { [DATA_META_KEY]: data } };
}

const deviceLine = (device: Device) => `${device.name} · ${device.runtime || device.platform}${device.kind === "device" ? " · physical device" : ""} · id ${device.id}${device.createdByHub ? device.ownedByInstance ? " · owned by this instance" : device.abandoned ? " · abandoned; simulator_claim required for cleanup" : ` · created by ${device.creationOwner?.label ?? "another Sim Stage instance"}` : ""}`;
const newestFirst = (left: Device, right: Device) => right.runtime.localeCompare(left.runtime, undefined, { numeric: true }) || left.name.localeCompare(right.name, undefined, { numeric: true });

/** What the model needs to pick, join or create a session, without the full device JSON. */
export function describeHub(state: HubState): string {
  const lines: string[] = state.instance ? [`Instance: ${state.instance.label} · ${state.instance.id}${state.instance.workspacePath ? ` · workspace ${state.instance.workspacePath}` : ""}`] : [];
  const connected = new Set(state.sessions.map(session => session.device.id));
  const shared = new Set(state.elsewhere?.map(session => session.deviceId));
  if (state.sessions.length) {
    lines.push("Sessions on this server (pass the session ID to other tools):", ...state.sessions.map(session =>
      `- ${session.device.name} (${session.device.kind}, ${session.device.runtime}) · session ${session.id}${state.focus?.deviceId === session.device.id ? " · shown in the viewer" : ""}${shared.has(session.device.id) ? " · shared with another chat or window" : ""}`));
  } else {
    lines.push("No sessions on this server. device_connect opens one; a busy device requires explicit share: true.");
  }
  const elsewhere = state.elsewhere?.filter(session => !connected.has(session.deviceId)) ?? [];
  if (elsewhere.length) {
    lines.push("", "Open in another Sim Stage instance (share: true explicitly shares control):", ...elsewhere.map(session =>
      `- ${session.deviceName} · id ${session.deviceId}${session.owners?.length ? ` · ${session.owners.map(owner => owner.label).join(", ")}` : ""}${session.otherTool ? " · taken over from another tool" : ""}`));
  }
  const available = state.devices.filter(device => device.available && !connected.has(device.id));
  const running = available.filter(device => device.kind === "simulator" ? device.state === "Booted" : /connected/i.test(device.state));
  const stopped = available.filter(device => device.kind === "simulator" && !running.includes(device)).sort(newestFirst);
  const physical = state.devices.filter(device => device.kind === "device" && !connected.has(device.id) && !running.includes(device));
  if (running.length) lines.push("", "Running (the user may be using these):", ...running.map(device => `- ${deviceLine(device)}`));
  if (stopped.length) {
    lines.push("", `Shut-down simulators (device_connect boots one):`, ...stopped.slice(0, 40).map(device => `- ${deviceLine(device)}`));
    if (stopped.length > 40) lines.push(`- …and ${stopped.length - 40} more`);
  }
  if (physical.length) lines.push("", "Physical devices:", ...physical.map(device => `- ${deviceLine(device)} · ${device.available ? device.state : "unavailable"}`));
  if (!state.devices.length) lines.push("", "No simulators or devices found.");
  lines.push("", "simulator_create makes a fresh simulator, or clones a shut-down one, so testing does not disturb the user's own devices.");
  if (state.warnings.length) lines.push("", ...state.warnings);
  return lines.join("\n");
}

const origins = {
  "new": "",
  "this-server": " This session was already open on this server, possibly in the viewer, so you share it with the user.",
  "sim-stage": " Joined the session another Sim Stage chat or window holds. Both can drive the device, so observe before acting.",
  "other-tool": " Took over another tool's Xcode session. That tool may still drive the device, and Sim Stage will not end its session.",
} as const;
export function describeConnection(session: ConnectedSession): string {
  return `Connected to ${session.device.name} (${session.device.kind}, ${session.device.runtime}). Session ID: ${session.id}.${origins[session.origin]} The viewer now shows this device. The current screen follows; use its snapshot for element refs.`;
}
function connectionResult(session: ConnectedSession, prefix = ""): CallToolResult {
  const result = captureResult(session.observation);
  const observation = result._meta?.[DATA_META_KEY] as CaptureState;
  return {
    ...result,
    content: [{ type: "text", text: `${prefix}${describeConnection(session)}\n\n${describeCapture(session.observation)}` }, ...result.content.filter(item => item.type !== "text")],
    _meta: { ...result._meta, [DATA_META_KEY]: { id: session.id, device: session.device, accessibilityEnabled: session.accessibilityEnabled, origin: session.origin, observation } },
  };
}
export async function callHubTool(hub: Hub, name: string, args: unknown, signal?: AbortSignal): Promise<CallToolResult> {
  try {
    switch (name) {
      case "open_sim_stage": case "sim_stage_preferences": case "sim_stage_status": {
        toolInputs[name].parse(args);
        const state = await hub.status();
        return textResult(describeHub(state), state);
      }
      case "device_connect": {
        const input = toolInputs.device_connect.parse(args);
        const session = await hub.connect(input.deviceId, { ...(input.takeOver ? { takeOver: true } : {}), ...(input.share ? { share: true } : {}) });
        return connectionResult(session);
      }
      case "simulator_create": {
        const input = toolInputs.simulator_create.parse(args);
        const device = await hub.createSimulator({ ...(input.deviceType ? { deviceType: input.deviceType } : {}), ...(input.runtime ? { runtime: input.runtime } : {}), ...(input.cloneFrom ? { cloneFrom: input.cloneFrom } : {}), ...(input.name ? { name: input.name } : {}) });
        const created = `Created ${device.name} (${device.runtime}), id ${device.id}. simulator_delete removes it when you are done.`;
        if (!input.connect) return textResult(`${created} device_connect boots it.`, { device });
        const session = await hub.connect(device.id);
        return connectionResult(session, `${created} `);
      }
      case "simulator_delete": {
        const input = toolInputs.simulator_delete.parse(args);
        const device = await hub.deleteSimulator(input.deviceId, input.requireDisconnected);
        return textResult(`Deleted ${device.name}.`, { deviceId: device.id, deleted: true });
      }
      case "simulator_claim": {
        const input = toolInputs.simulator_claim.parse(args);
        const device = await hub.claimSimulator(input.deviceId);
        return textResult(`Claimed abandoned simulator ${device.name}. This instance is now responsible for its cleanup.`, { device });
      }
      case "device_capture": {
        const input = toolInputs.device_capture.parse(args);
        const { sessionId, ...options } = input;
        return captureResult(await hub.capture(sessionId, options));
      }
      case "device_frame": {
        const input = toolInputs.device_frame.parse(args);
        return captureResult(await hub.frame(input.sessionId));
      }
      case "device_stream": {
        const input = toolInputs.device_stream.parse(args);
        const stream = await hub.stream(input.sessionId, input.codec, input.maxDimension);
        const descriptor = dataResult({ ...stream, resizable: true });
        // Reading consumes the single-use ticket, so only an embedded viewer
        // can opt in. WebSocket viewers still redeem their own ticket.
        if (!stream.streamId) return descriptor;
        try {
          signal?.throwIfAborted();
          if (!input.initialBatch) return descriptor;
          const batch = await hub.streamRead(input.sessionId, stream.streamId);
          signal?.throwIfAborted();
          return { ...descriptor, _meta: { "sim-stage/video": batch } };
        } catch (error) {
          // The caller never received a descriptor and cannot stop this relay.
          if (!(error instanceof SessionExpiredError)) await hub.streamStop(input.sessionId, stream.streamId);
          throw error;
        }
      }
      case "device_stream_resize": {
        const input = toolInputs.device_stream_resize.parse(args);
        return dataResult({ accepted: hub.streamResize(input.sessionId, input.streamId, input.maxDimension) });
      }
      case "device_stream_read": {
        const input = toolInputs.device_stream_read.parse(args);
        const batch = await hub.streamRead(input.sessionId, input.streamId, input.recover);
        // Native video belongs only to the app. No frame bytes enter model text or structured context.
        return { content: [{ type: "text", text: "Simulator video batch." }], _meta: { "sim-stage/video": batch } };
      }
      case "device_stream_stop": {
        const input = toolInputs.device_stream_stop.parse(args);
        await hub.streamStop(input.sessionId, input.streamId);
        return dataResult({ stopped: true });
      }
      case "device_keyboard": {
        const { sessionId, input, streamId } = toolInputs.device_keyboard.parse(args);
        const text = await hub.keyboard(sessionId, input, streamId, signal);
        return { content: [], structuredContent: text === undefined ? {} : { text } };
      }
      case "simulator_utilities": {
        const { sessionId, operation } = toolInputs.simulator_utilities.parse(args);
        return { content: [], structuredContent: await hub.utilities(sessionId, operation) };
      }
      case "device_input": {
        const input = toolInputs.device_input.parse(args);
        await hub.input(input.sessionId, input.events, input.streamId, input.sequence);
        return dataResult({ delivered: input.events.length });
      }
      case "device_action": {
        const input = toolInputs.device_action.parse(args);
        return captureResult(await hub.action(input.sessionId, input.action, { screenshot: input.screenshot, ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}), ...(input.settle !== undefined ? { settle: input.settle } : {}), ...(input.resolution ? { resolution: input.resolution } : {}) }));
      }
      case "device_settings": {
        const input = toolInputs.device_settings.parse(args);
        return captureResult(await hub.settings(input.sessionId, input.settings, { screenshot: input.screenshot, ...(input.resolution ? { resolution: input.resolution } : {}) }));
      }
      case "device_disconnect": {
        const input = toolInputs.device_disconnect.parse(args);
        await hub.disconnect(input.sessionId);
        return textResult("Disconnected. Temporary simulator controls may have been restored. Other chats and windows keep their sessions.", { sessionId: input.sessionId, disconnected: true });
      }
      case "simulator_get_state": {
        const input = computerInputs.simulator_get_state.parse(args);
        return captureResult(await hub.capture(input.sessionId, { simulatorOnly: true, accessibilityEnabled: true, updateAccessibilityPreference: false, screenshot: input.screenshot }));
      }
      case "simulator_screenshot": {
        const input = computerInputs.simulator_screenshot.parse(args);
        return captureResult(await hub.capture(input.sessionId, { simulatorOnly: true, accessibilityEnabled: false, updateAccessibilityPreference: false, screenshot: "always" }));
      }
      case "simulator_click": case "simulator_drag": case "simulator_scroll": case "simulator_type_text": case "simulator_press_key": {
        const input = computerAction(name as ComputerToolName, args);
        return captureResult(await hub.action(input.sessionId, input.action, input.options));
      }
      default: throw new Error(`Unknown device tool: ${name}`);
    }
  } catch (error) {
    const message = error instanceof z.ZodError
      ? error.issues.map(issue => issue.message).join(" ")
      : error instanceof Error ? error.message : String(error);
    return {
      isError: true,
      content: [{ type: "text", text: message }],
      ...(error instanceof DeviceConflictError ? { _meta: { errorCode: error.code, deviceId: error.deviceId, owners: error.owners, ...(error.code === "DEVICE_BUSY" && name === "device_connect" ? { choices: ["choose-device", "create-simulator", "share-control"] } : {}) } } : {}),
      ...(error instanceof SessionExpiredError ? { _meta: { errorCode: error.code, sessionId: (args as { sessionId: string }).sessionId } } : {}),
    };
  }
}

export async function appHtml(assetRoot: URL, preview = false): Promise<string> {
  const [script, style] = await Promise.all([readFile(new URL("app.js", assetRoot), "utf8"), readFile(new URL("app.css", assetRoot), "utf8")]);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sim Stage</title><style>${style.replaceAll("</style", "<\\/style")}</style></head><body><main id="root"></main>${preview ? '<script>globalThis.__SIM_STAGE_PREVIEW__=true;</script>' : ""}<script type="module">${script.replaceAll("</script", "<\\/script")}</script></body></html>`;
}

export function createHubServer(hub: Hub, assetRoot: URL): McpServer {
  const server = new McpServer({ name: "sim-stage", version, icons }, { instructions: "Launch the embedded MCP widget with open_sim_stage by default. Use a standalone preview only on request or if the widget is unavailable. sim_stage_status lists sessions on this server, devices open in other Sim Stage chats or windows, and every device. Reuse a listed session ID, or device_connect a device: it boots a stopped simulator, reuses this server's session, or explicitly shares a busy device with share: true. Viewer selections stay on this server. To keep testing off the user's own simulator, simulator_create makes a fresh one (or clones a shut-down one); simulator_delete removes it afterwards. Observe before acting. Work in small verified steps: observe, act on one element by ref, then read the returned screen to confirm the result before the next step. Results are text-first: the element list describes the screen, and with the default screenshot: \"auto\" an image is attached only when the elements cannot describe it. Pass screenshot: \"always\" to judge layout, color or images. Coordinates are logical device points in coordinateSpace. accessibilityEnabled controls whether elements are exposed; it does not change iOS accessibility settings. Device operations pass through Apple's Xcode bridge. Restore changed settings and disconnect sessions when finished." });
  registerAppResource(server, "Sim Stage", UI_URI, {}, async () => ({ contents: [{
    uri: UI_URI, mimeType: RESOURCE_MIME_TYPE, text: await appHtml(assetRoot),
    _meta: { "openai/ui": { preferredDisplayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] } satisfies OpenAIUiResourceMetadata, ui: {
      prefersBorder: false,
      permissions: { clipboardWrite: {} },
      csp: { connectDomains: [], resourceDomains: [], frameDomains: [] },
    } },
  }] }));
  const definitions: { name: ToolName; title: string; description: string; readOnly: boolean; destructive?: boolean; openWorld?: boolean; appOnly?: boolean; opening?: OpenAIUiToolMetadata }[] = [
    { name: "open_sim_stage", title: "Sim Stage", description: "Open the local Sim Stage. View and control simulators or connected Apple devices beside the conversation.", readOnly: true, opening: { entrypoints: [{ type: "global" }, { type: "thread" }], preferredModelDisplayMode: "inline" } },
    { name: "sim_stage_preferences", title: "Sim Stage settings", description: "Open Sim Stage device and accessibility controls.", readOnly: true, opening: { entrypoints: [{ type: "settings", searchTerms: ["device", "simulator", "accessibility"] }] } },
    { name: "sim_stage_status", title: "List Apple devices", description: "List sessions open on this server (reuse their session IDs), devices open in other Sim Stage chats or windows, running devices, shut-down simulators and paired physical devices. Physical-device availability reflects discovery and pairing; device_connect confirms Apple's interaction eligibility.", readOnly: true },
    { name: "device_connect", title: "Connect device", description: "Open an interaction session on a device ID from sim_stage_status and show it in the viewer. Boots a stopped simulator. If this server already has a session for the device, returns it; if another Sim Stage instance holds the device, refuses by default. Only share: true explicitly joins for shared control. A device held by another tool needs takeOver: true, after asking the user. Returns a session ID for the other tools; Xcode's session key stays on the server.", readOnly: false, destructive: true },
    { name: "simulator_create", title: "Create simulator", description: "Create a new simulator by device type (for example \"iPhone 17 Pro\"), optionally on a specific runtime, or clone a shut-down simulator with its apps and data. By default it boots the simulator and opens a session, returning the session ID. Use it to test without disturbing the user's own simulators.", readOnly: false },
    { name: "simulator_claim", title: "Claim abandoned simulator", description: "Explicitly claim cleanup ownership of a simulator previously created by Sim Stage. Refuses a live creator, any active session, or a device not recorded as created by Sim Stage. Does not boot or erase the device. Inspect its ID and abandonment status first.", readOnly: false, destructive: false },
    { name: "simulator_delete", title: "Delete simulator", description: "Delete a disposable simulator owned by this instance. Refuses user devices, another creator, or any foreign holder. Disconnects local sessions before exact-device shutdown and deletion. Recover abandoned Sim Stage devices explicitly with simulator_claim.", readOnly: false, destructive: true },
    { name: "device_capture", title: "Capture device screen", description: "Observe the device: returns the on-screen accessibility elements (role, label, identifier, value, tap point) as text, plus a screenshot sized in logical points when the elements cannot describe the screen or screenshot is \"always\". Call this before acting, then act on elements by ref with device_action. accessibilityEnabled shows or hides elements and saves that preference for this viewer session; it does not change VoiceOver.", readOnly: false, destructive: true },
    { name: "device_frame", title: "Stream device frame", description: "Return a compressed screen-only frame for the live viewer. No accessibility hierarchy or settings.", readOnly: true, appOnly: true },
    { name: "device_stream", title: "Stream simulator video", description: "Start a stateful live hardware HEVC or H.264 simulator video connection for the viewer. Accessibility and device actions continue through MCP tools.", readOnly: false, appOnly: true },
    { name: "device_stream_read", title: "Read simulator video", description: "Read a bounded batch of native video access units through the host transport for the embedded viewer.", readOnly: true, appOnly: true },
    { name: "device_stream_resize", title: "Resize simulator video", description: "Adjust the maximum encoded edge for an unshared live stream without suspending viewer input.", readOnly: false, appOnly: true },
    { name: "device_stream_stop", title: "Stop simulator video", description: "Release an embedded viewer's native video relay and revoke its stream capability.", readOnly: false, destructive: true, appOnly: true },
    { name: "device_keyboard", title: "Simulator keyboard", description: "Deliver the viewer’s focused text, editing keys and explicit clipboard actions to a simulator.", readOnly: false, destructive: true, openWorld: true, appOnly: true },
    { name: "simulator_utilities", title: "Simulator controls", description: "Manage presentation, local imports and apps on the selected simulator.", readOnly: false, destructive: true, openWorld: true, appOnly: true },
    { name: "device_input", title: "Live simulator input", description: "Deliver the viewer's live touches and Home presses to a simulator with running video. Coordinates are fractions of the displayed video frame; timing between events is preserved.", readOnly: false, destructive: true, openWorld: true, appOnly: true },
    { name: "device_action", title: "Control device", description: "Act on the device, then return the resulting element list (and a screenshot per the screenshot option) after animations settle. Prefer element targets over coordinates: {\"type\":\"tap\",\"element\":{\"ref\":\"e12\"}} or {\"element\":{\"label\":\"General\",\"role\":\"Button\"}}. Refs require the snapshot from the latest capture or action result; selectors are resolved against a fresh observation. Other actions: type (optionally into an element, which is tapped first), scroll (direction is where the content goes: \"down\" reveals content below; optionally within an element), swipe with coordinates, path (simulators only, 2–256 logical {x,y,dt} points with optional second:{x,y} throughout, first dt zero then milliseconds between points, up to 5 seconds), button (home, lock, volumeUp, volumeDown), orientation, launchApp by bundle ID, openSettings. Coordinates are logical points and match pixels in the default screenshot.", readOnly: false, destructive: true, openWorld: true },
    { name: "device_settings", title: "Change device settings", description: "Change device appearance, Dynamic Type size, motion, transparency, or contrast through Apple's supported local tools. Settings persist on the selected device. Omit settings to refresh values changed outside Sim Stage. Returns the current screen and actual observed setting values when available.", readOnly: false, destructive: true },
    { name: "device_disconnect", title: "Disconnect device", description: "End the Apple interaction session and release its resources.", readOnly: false, destructive: true },
    { name: "simulator_get_state", title: "Observe simulator", description: "Simulator computer use: get the selected simulator's accessibility elements, logical point coordinates and snapshot, with a screenshot when the elements cannot describe the screen or screenshot is \"always\". Use element numbers or refs with this snapshot for input. Observations do not change the viewer's accessibility preference. Requires a device_connect session for a simulator.", readOnly: true },
    { name: "simulator_screenshot", title: "Simulator screenshot", description: "Simulator computer use: always capture an image of the selected simulator's screen, sized in logical points, without the element list. Returns coordinateSpace for mapping image positions. Does not change the viewer's accessibility preference.", readOnly: true },
    { name: "simulator_click", title: "Click simulator", description: "Click, double click or long press inside the selected simulator. Target an element number/ref with the snapshot from simulator_get_state, an accessibility selector, or [x,y] in logical points. Returns the resulting screen and accessibility elements. Input never targets the Mac desktop.", readOnly: false, destructive: true, openWorld: true },
    { name: "simulator_drag", title: "Drag in simulator", description: "Drag from one logical [x,y] point to another inside the selected simulator. Returns the resulting screen and accessibility state. Use current simulator_get_state coordinates.", readOnly: false, destructive: true, openWorld: true },
    { name: "simulator_scroll", title: "Scroll simulator", description: "Scroll the selected simulator, optionally at a logical [x,y] point or within an accessibility element. Down reveals content below; right reveals content to the right. Distance is a fraction of the visible region. Returns the resulting screen. Gestures reach the foreground app and can trigger its refresh or other behavior.", readOnly: false, destructive: true, openWorld: true },
    { name: "simulator_type_text", title: "Type in simulator", description: "Type literal Unicode text inside the selected simulator, optionally focusing a target first. Target accepts [x,y], a selector or an element number/ref with its snapshot. Focus and typing execute together. Returns the resulting screen and accessibility state.", readOnly: false, destructive: true, openWorld: true },
    { name: "simulator_press_key", title: "Press simulator key", description: "Press a supported keyboard or hardware key on the selected simulator: Return, Tab, Backspace, Home, Lock, VolumeUp or VolumeDown. Returns the resulting screen. Modifier shortcuts and desktop keyboard events are not exposed.", readOnly: false, destructive: true, openWorld: true },
  ];
  const tools: Tool[] = [];
  for (const definition of definitions) {
    const config = {
      ...(definition.opening ? { icons } : {}),
      title: definition.title,
      description: definition.description,
      inputSchema: toolInputs[definition.name],
      annotations: { readOnlyHint: definition.readOnly, destructiveHint: definition.destructive ?? false, openWorldHint: definition.openWorld ?? false },
      _meta: {
        ui: { visibility: definition.appOnly ? ["app"] : ["app", "model"], ...(definition.opening ? { resourceUri: UI_URI } : {}) },
        ...(definition.opening ? { "openai/ui": definition.opening } : {}),
      },
    };
    registerAppTool(server, definition.name, config, (args: unknown, extra: { signal: AbortSignal }) => callHubTool(hub, definition.name, args, extra.signal));
    tools.push({ ...config, name: definition.name, inputSchema: z.toJSONSchema(config.inputSchema, { io: "input", target: "draft-7" }) as Tool["inputSchema"] });
  }
  // McpServer's registration drops icons; publish the complete standard Tool metadata.
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  return server;
}
