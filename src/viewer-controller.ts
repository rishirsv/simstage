import { App } from "@modelcontextprotocol/ext-apps";
import { deliveryBoundMs, VideoMetrics } from "./video-metrics.js";
import { version } from "./version.js";
import { applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { OpenAIExtensions, OPENAI_MODEL_CONTEXT_KEY } from "@openai/mcp-extensions/app";
import { DATA_META_KEY, HIERARCHY_META_KEY, deviceSchema, maxStreamDimension, minStreamDimension, sessionSchema, type CaptureState, type Device, type DeviceAction, type DeviceActivity, type DeviceFocus, type DeviceSettings, type HubState, type Session } from "./shared.js";
import { bindKeyboard } from "./keyboard.js";
import { movedPastTap, normalizedPoint, pairedTouch, StillGesture, ViewerInput, WheelDrag, wheelPixels, type Point } from "./viewer-input.js";
import { screenToDevicePoint } from "./screen-mapping.js";
import { coordinateSpaceMatchesFrame, SimulatorVideoPlayer, type SimulatorStream, type SimulatorVideoTransport } from "./video-player.js";
import { preferredVideoCodec, type VideoCodec } from "./video-codec.js";

type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;
/** Results the model also reads keep the viewer's state in _meta; app-only results use structuredContent. */
export const resultData = (result: ToolResult) => (result._meta?.[DATA_META_KEY] ?? result.structuredContent) as Record<string, unknown> | undefined;
type ScreenImage = { type: "image"; data: string; mimeType: "image/png" | "image/jpeg" };
type PreviewWindow = Window & { __SIM_STAGE_PREVIEW__?: boolean };

// Collection starts on explicit request. Pass false to read the final totals and stop.
let videoMetrics: VideoMetrics | undefined;
export function getVideoDiagnostics(enabled = true) {
  if (enabled) videoMetrics ??= new VideoMetrics();
  const result = videoMetrics?.snapshot() ?? {};
  if (!enabled) videoMetrics = undefined;
  if (videoPlayer) videoPlayer.onmilestone = videoMetrics?.record;
  return result;
}

let preview = false;
let useVideoRelay = true;
let app: App;
export const hostForDownloads = () => preview ? undefined : app;
let extensions: OpenAIExtensions;
let attachment = 0;
let disposeAttachment: (() => void) | undefined;
let root: HTMLElement;
let screen: HTMLImageElement;
let videoCanvas: HTMLCanvasElement;
let screenFrame: HTMLElement;
let gestureMark: HTMLElement;
let selectedDeviceId = "";
let liveEnabled = true;
// A frozen (or still reconnecting) surface is never an input target.
let awaitingFrame = false;
let targetsVisible = false;
let targetsCurrent = false;
// A live transition can outlast the action that triggered it. Wait for a
// quiet interval, or confirm unchanged controls on a continuously animated app.
let targetMotion: { until: number; sampleAt: number; snapshot?: number } | undefined;
const motionQuietMs = 250;
const motionSampleMs = 1000;
let keyboard: ReturnType<typeof bindKeyboard> | undefined;
let inspecting = false;
let pickElement: ((point: { x: number; y: number }) => void) | undefined;
let recordStep: ((point: Point) => void) | undefined;
let videoReady = false;
let settingsOpen = false;
let hub: HubState = { devices: [], sessions: [], warnings: [] };
let session: Session | undefined;
let busyDevice: { deviceId: string } | undefined;
let capture: CaptureState | undefined;
let screenImage: ScreenImage | undefined;
let busy = false;
let initialized = false;
let ended = false;
let visible = true;
let lifecycle = 0;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let videoPlayer: SimulatorVideoPlayer | undefined;
let socketStream: SimulatorStream | undefined;
let videoSessionId: string | undefined;
let videoStarting = false;
let videoGeneration = 0;
let videoFailures = 0;
let h264Fallback = false;
let lastVideoError = "";
let videoRetryTimer: ReturnType<typeof setTimeout> | undefined;
let videoObservationPending = false;
let videoObservationTimer: ReturnType<typeof setTimeout> | undefined;
let videoDimensions: { width: number; height: number } | undefined;
let videoRequestedDimension: number | undefined;
let videoResizeTimer: ReturnType<typeof setTimeout> | undefined;
let videoResizeTarget: number | undefined;
let videoSizeFloor: number | undefined;
let coordinateRefreshPending = false;
let lastCoordinateRefresh = 0;
let disconnecting = false;
let connection: AbortController | undefined;
let manuallyDisconnected = false;
// Live frames run outside run() so they never lock controls; a user action bumps
// the generation so any frame requested before it cannot overwrite its result.
let frameRequest: AbortController | undefined;
let frameGeneration = 0;
let frameFailure: { count: number; message: string } | undefined;
let contextEnabled = false;
const retiredSessionIds = new Set<string>();
let attachedAt: string | undefined;
let observedSettings: DeviceSettings = {};
let pointerStart: StillGesture | undefined;
// Live input streams touches to the simulator while the pointer moves; Xcode input remains the fallback.
let liveTouch: { id: number; origin: Point; point: Point; paired: boolean; parallel: boolean; tapStart?: PointerEvent; second?: { id: number; point: Point } } | undefined;
let wheel: WheelDrag | undefined;
let stillWheel: { timer: ReturnType<typeof setTimeout>; delta: Point } | undefined;
let liveInput: ViewerInput | undefined;
let liveInputError: string | undefined;
let renderedAt: number[] = [];
let fpsLabelAt = 0;
let videoFps: number | undefined;
let videoCodec: "HEVC" | "H.264" | undefined;
let lastActivityId: number | undefined;

export interface ViewerState {
  hub: HubState;
  session?: Session;
  busyDevice?: { deviceId: string };
  capture?: CaptureState;
  selectedDeviceId: string;
  initialized: boolean;
  busy: boolean;
  ended: boolean;
  liveEnabled: boolean;
  inputReady: boolean;
  inputError?: string;
  /** A still-mode action returned its immediate observation. The next frame can show a transition. */
  refreshing: boolean;
  targetsReady: boolean;
  targetsMoving: boolean;
  connecting: boolean;
  videoRetrying: boolean;
  videoReady: boolean;
  /** Touches and Home go straight to the simulator instead of through Xcode. */
  liveInput: boolean;
  /** Frames drawn in the last second; 0 while the screen is still, undefined without live video. */
  videoFps?: number;
  videoCodec?: "HEVC" | "H.264";
  /** The latest action taken through MCP tools, by the model or the viewer. */
  activity?: DeviceActivity;
  videoDimensions?: { width: number; height: number };
  videoMessage: string;
  videoError: boolean;
  notice: string;
  noticeError: boolean;
  settings: DeviceSettings;
  contextEnabled: boolean;
  attachmentStatus: string;
  attached: boolean;
}
function initialState(): ViewerState {
  return {
    hub, selectedDeviceId, initialized, busy, ended, liveEnabled, videoReady, liveInput: false,
    inputReady: false, targetsReady: false, targetsMoving: false, refreshing: false, connecting: false, videoRetrying: false,
    videoMessage: "", videoError: false,
    notice: "Connecting to Sim Stage…", noticeError: false,
    settings: {}, contextEnabled, attachmentStatus: "Attach a screen to your next message.", attached: false,
  };
}
let snapshot = initialState();
const listeners = new Set<() => void>();
export const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const getSnapshot = () => snapshot;

function publish(patch: Partial<ViewerState> = {}) {
  const inputReady = canInteract();
  snapshot = { ...snapshot, hub, session, busyDevice, capture, selectedDeviceId, initialized, busy, ended,
    liveEnabled, videoReady, liveInput: liveInputReady(), inputReady, inputError: liveInputError,
    refreshing: snapshot.refreshing && inputReady && !videoReady,
    targetsReady: targetsVisible && targetsCurrent && inputReady && !!capture?.session.accessibilityEnabled &&
      (!videoDimensions || coordinateSpaceMatchesFrame(capture.coordinateSpace, videoDimensions)),
    targetsMoving: targetsVisible && !targetsCurrent && inputReady && targetMotion?.snapshot !== undefined,
    connecting: !!connection,
    videoRetrying: videoRetryTimer !== undefined || videoFailures > 0 && !videoReady && (videoStarting || !!videoPlayer),
    videoFps, videoCodec, videoDimensions, settings: observedSettings, contextEnabled, ...patch };
  listeners.forEach(listener => listener());
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function showNotice(message: string, error = false) {
  publish({ notice: message, noticeError: error });
}

export function dismissNotice() { showNotice(""); }

function resultError(result: ToolResult) {
  return result.content.filter(item => item.type === "text").map(item => item.text).join("\n") || "Sim Stage could not complete this action.";
}

async function callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
  const attached = attachment;
  const currentApp = app;
  const currentPreview = preview;
  let result: ToolResult;
  if (currentPreview) {
    const response = await fetch("/api/tool", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, arguments: args }), signal });
    if (!response.ok) throw new Error(`Sim Stage transport failed (${response.status}).`);
    result = await response.json() as ToolResult;
  } else {
    result = await currentApp.callServerTool({ name, arguments: args }, signal ? { signal } : undefined);
  }
  signal?.throwIfAborted();
  if (attached !== attachment || ended) {
    if (name === "device_stream") {
      const stream = result.structuredContent as unknown as SimulatorStream | undefined;
      if (stream?.streamId) {
        const parameters = { name: "device_stream_stop", arguments: { sessionId: stream.sessionId, streamId: stream.streamId } };
        if (currentPreview) void fetch("/api/tool", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(parameters) }).catch(() => {});
        else void currentApp.callServerTool(parameters).catch(() => {});
      }
    }
    throw new Error("Viewer attachment ended.");
  }
  if (result.isError) {
    if (result._meta?.errorCode === "DEVICE_BUSY" && Array.isArray(result._meta.choices) && result._meta.choices.includes("share-control") && typeof result._meta.deviceId === "string") busyDevice = { deviceId: result._meta.deviceId };
    if (result._meta?.errorCode === "SESSION_EXPIRED" && result._meta.sessionId === session?.id) clearSession();
    throw new Error(resultError(result));
  }
  return result;
}

function updateControls() { publish(); }

function canInteract() {
  return !!session && initialized && !ended && liveEnabled && visible && !document.hidden &&
    !connection && !disconnecting && !awaitingFrame && (videoReady || !!capture);
}

function invalidateTargets(clearActivity = true) {
  // Ignore observations started before a gesture, including late responses
  // from a capture started immediately before a human moved the screen.
  frameGeneration++;
  targetMotion = undefined;
  if (!targetsCurrent && !snapshot.targetsMoving && !(clearActivity && snapshot.activity)) return;
  targetsCurrent = false;
  publish(clearActivity ? { activity: undefined } : {});
}

export function setTargetsVisible(value: boolean) {
  if (value === targetsVisible) return;
  targetsVisible = value;
  if (session?.accessibilityEnabled || targetMotion) invalidateTargets(false);
  scheduleVideoObservation(0);
  if (!videoReady) schedulePoll();
}

/** Viewer utilities stay bound to the device shown when the user acted. */
export async function connectedCall(name: string, args: Record<string, unknown> = {}, options: { sessionId?: string } = {}) {
  const epoch = lifecycle;
  const id = options.sessionId ?? session?.id;
  const operation = name === "simulator_utilities" ? args.operation as { type?: string; transfer?: string } | undefined : undefined;
  const utility = operation?.type;
  // A switch can interrupt an upload while the old session remains open.
  // Only cleanup of that exact transfer may follow the viewer off-device.
  if (utility === "cancel") {
    if (ended || !options.sessionId || !operation?.transfer) throw new Error("Could not identify the original file transfer.");
    return callTool(name, { sessionId: options.sessionId, operation: { type: "cancel", transfer: operation.transfer } });
  }
  const readOnly = utility === "apps" || utility === "controls" || utility === "displays";
  const allowed = () => !!id && id === session?.id && epoch === lifecycle && !ended && (readOnly || canInteract());
  if (!allowed()) throw new Error("Resume the selected device before continuing.");
  const mutation = name === "device_action" || name === "device_settings" && !!args.settings ||
    !!utility && ["set", "restore", "openURL", "install"].includes(utility);
  if (mutation) invalidateTargets();
  const generation = frameGeneration;
  try {
    const result = await callTool(name, { ...args, sessionId: id });
    if (!allowed()) throw new Error("The viewer changed. Check the original device before repeating this action.");
    if (args.updateAccessibilityPreference !== false && resultData(result)?.screenshot && frameGeneration === generation) applyCapture(result, epoch);
    return result;
  } catch (error) {
    if (mutation) invalidateFailedStill(epoch);
    throw error;
  } finally {
    if (mutation && allowed()) scheduleVideoObservation(250);
  }
}

function invalidateFailedStill(epoch: number) {
  if (epoch !== lifecycle || ended || videoReady) return;
  // The device might have acted before the reply failed. Keep the old image
  // visible, but only an observation begun after this failure can unlock it.
  awaitingFrame = true;
  cancelFrame();
  invalidateTargets();
  cancelGesture();
  publish();
  if (!busy) schedulePoll();
}

function cancelFrame() {
  frameRequest?.abort();
  frameRequest = undefined;
}

function resetStream() {
  cancelFrame();
  coordinateRefreshPending = false;
  frameFailure = undefined;
}

function frameRecovered() {
  const message = frameFailure?.message;
  frameFailure = undefined;
  if (message && snapshot.noticeError && snapshot.notice === message) dismissNotice();
}

function stopPolling() {
  if (pollTimer !== undefined) clearTimeout(pollTimer);
  pollTimer = undefined;
}

function canStreamVideo() {
  return !ended && initialized && liveEnabled && !document.hidden && visible && !disconnecting && session?.device.kind === "simulator";
}

function videoStatus(message: string, error = false) {
  if (snapshot.videoMessage !== message || snapshot.videoError !== error) publish({ videoMessage: message, videoError: error });
}

function stopVideo(reset = false) {
  videoGeneration++;
  cancelGesture();
  liveInput?.dispose();
  liveInput = undefined;
  if (videoResizeTimer !== undefined) clearTimeout(videoResizeTimer);
  videoResizeTimer = videoResizeTarget = undefined;
  videoPlayer?.stop();
  if (socketStream) stopVideoStream(socketStream);
  socketStream = undefined;
  videoPlayer = undefined;
  videoSessionId = undefined;
  videoStarting = false;
  // A capture may be seconds older than the last visible frame. Stop the
  // decoder in place instead of revealing that older image on pause.
  if (!reset && videoReady) {
    awaitingFrame = true;
    invalidateTargets();
  }
  if (reset || !awaitingFrame) videoCanvas.hidden = true;
  videoReady = false;
  if (videoCanvas.hidden) videoDimensions = undefined;
  videoRequestedDimension = undefined;
  renderedAt = [];
  videoFps = videoCodec = undefined;
  screenFrame.hidden = !capture && videoCanvas.hidden;
  if (videoRetryTimer !== undefined) clearTimeout(videoRetryTimer);
  if (videoObservationTimer !== undefined) clearTimeout(videoObservationTimer);
  videoRetryTimer = videoObservationTimer = undefined;
  videoObservationPending = false;
  targetMotion = undefined;
  if (reset) {
    resetStream();
    lastActivityId = undefined;
    keyboard?.cancel();
    awaitingFrame = targetsCurrent = false;
    liveInputError = undefined;
    videoFailures = 0;
    lastVideoError = "";
    lastCoordinateRefresh = 0;
    videoSizeFloor = undefined;
  }
  publish(reset ? { activity: undefined } : {});
}

function scheduleVideoObservation(delay = 5000) {
  if (videoObservationTimer !== undefined) clearTimeout(videoObservationTimer);
  videoObservationTimer = undefined;
  if (!targetsVisible || !canStreamVideo() || !videoPlayer || !session?.accessibilityEnabled) return;
  videoObservationTimer = setTimeout(() => {
    videoObservationTimer = undefined;
    if (busy || pointerStart || liveTouch || wheel || liveInput?.busy || videoObservationPending || !videoReady) { scheduleVideoObservation(250); return; }
    if (targetMotion) {
      // A single timer follows the latest draw. Don't request a tree on each frame.
      const wait = Math.min(targetMotion.until, targetMotion.sampleAt) - performance.now();
      if (wait > 0) { scheduleVideoObservation(Math.ceil(wait)); return; }
    }
    const epoch = lifecycle, generation = videoGeneration;
    videoObservationPending = true;
    void captureCurrent(epoch, undefined, true).catch(error => {
      if (generation !== videoGeneration || epoch !== lifecycle || ended || !targetsVisible) return;
      invalidateTargets(false);
      showNotice(errorMessage(error), true);
    }).finally(() => {
      if (generation !== videoGeneration) return;
      videoObservationPending = false;
      if (epoch === lifecycle && !ended && videoObservationTimer === undefined) scheduleVideoObservation();
    });
  }, delay);
}

function refreshVideoCoordinates() {
  if (coordinateRefreshPending || busy || !capture || !videoDimensions || coordinateSpaceMatchesFrame(capture.coordinateSpace, videoDimensions) || performance.now() - lastCoordinateRefresh < 1000) return;
  coordinateRefreshPending = true;
  lastCoordinateRefresh = performance.now();
  const epoch = lifecycle;
  void captureCurrent(epoch).catch(error => {
    if (epoch === lifecycle && !ended) showNotice(errorMessage(error), true);
  }).finally(() => { if (epoch === lifecycle && !ended) coordinateRefreshPending = false; });
}

function stopVideoStream(stream: SimulatorStream) {
  if (stream.streamId) void callTool("device_stream_stop", { sessionId: stream.sessionId, streamId: stream.streamId }).catch(() => {});
}

function receiveActivity(sessionId: string, items: unknown[]) {
  const point = (value: unknown) => value === undefined || (typeof value === "object" && value !== null && Number.isFinite((value as { x?: unknown }).x) && Number.isFinite((value as { y?: unknown }).y));
  const latest = items.filter((item): item is DeviceActivity => typeof item === "object" && item !== null
    && Number.isInteger((item as DeviceActivity).id) && typeof (item as DeviceActivity).summary === "string"
    && point((item as DeviceActivity).point) && point((item as DeviceActivity).to)).at(-1);
  if (!latest || session?.id !== sessionId) return;
  if (lastActivityId !== undefined && latest.id <= lastActivityId) return;
  lastActivityId = latest.id;
  invalidateTargets(false);
  scheduleVideoObservation(300);
  publish({ activity: latest });
}

export function decodeBase64(value: string) {
  const bytes = Uint8Array as Uint8ArrayConstructor & { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> };
  if (typeof bytes.fromBase64 === "function") return bytes.fromBase64(value);
  const binary = atob(value);
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) output[index] = binary.charCodeAt(index);
  return output;
}

/**
 * One read is pending at a time. ChatGPT's desktop host runs at most three
 * requests per MCP app at once, and live input must not queue behind video.
 * The server answers as soon as a frame exists, so a single read keeps up at 60 fps.
 */
function videoTransport(stream: SimulatorStream, initial?: { result: ToolResult; started: number }): SimulatorVideoTransport {
  let stopped = false;
  let sequence = 0;
  return {
    async read(recover = false) {
      // A bundled first read has the same sequence and age checks as later reads.
      const started = initial?.started ?? performance.now();
      const result = initial?.result ?? await callTool("device_stream_read", { sessionId: stream.sessionId, streamId: stream.streamId, ...(recover ? { recover: true } : {}) });
      initial = undefined;
      if (stopped) return [];
      const batch = result._meta?.["sim-stage/video"] as { sessionId?: string; streamId?: string; sequence?: unknown; waitMs?: unknown; frames?: unknown; active?: boolean; activity?: unknown; focus?: DeviceFocus } | undefined;
      if (!batch || batch.sessionId !== stream.sessionId || batch.streamId !== stream.streamId || batch.active !== true || !Array.isArray(batch.frames) || !batch.frames.every(frame => typeof frame === "object" && frame !== null && Number.isInteger(frame.id) && Number.isFinite(frame.capturedAtUnixMs) && Number.isFinite(frame.ageMs) && typeof frame.data === "string")) throw new Error("Sim Stage returned an incomplete video batch.");
      // A lost or repeated batch breaks the decoder's reference chain.
      if (batch.sequence !== sequence) throw new Error("Sim Stage video batches arrived out of order.");
      sequence++;
      if (Array.isArray(batch.activity)) receiveActivity(stream.sessionId, batch.activity);
      followFocus(batch.focus);
      return (batch.frames as { id: number; capturedAtUnixMs: number; ageMs: number; data: string }[]).map(frame => ({ ...frame, ageMs: frame.ageMs + deliveryBoundMs(performance.now() - started, batch.waitMs), data: decodeBase64(frame.data) }));
    },
    stop() {
      if (stopped) return;
      stopped = true;
      stopVideoStream(stream);
    },
  };
}

/**
 * Video larger than the displayed frame only costs bandwidth and decode time.
 * The still sits under the canvas at the same size. Before the first still,
 * assume portrait, whose long edge is the frame's maximum height.
 */
function videoMaxDimension(ignoreFloor = false) {
  const dimensions = videoDimensions ?? capture?.coordinateSpace;
  const style = getComputedStyle(videoCanvas);
  const availableWidth = parseFloat(style.maxWidth), availableHeight = parseFloat(style.maxHeight);
  // The encoded canvas has an intrinsic size. Its displayed rectangle cannot
  // reveal newly available space after downsizing, so fit the device aspect
  // ratio to the CSS limits derived from the stage instead.
  let edge: number;
  if (dimensions && availableWidth > 0 && availableHeight > 0) {
    edge = Math.max(dimensions.width, dimensions.height) * Math.min(availableWidth / dimensions.width, availableHeight / dimensions.height);
  } else {
    const shown = screen.getBoundingClientRect();
    const stage = screenFrame.parentElement;
    edge = Math.max(shown.width, shown.height) || availableHeight || Math.max(stage?.clientWidth ?? 0, stage?.clientHeight ?? 0);
  }
  const pixels = Math.max(edge * (window.devicePixelRatio || 1), ignoreFloor ? 0 : videoSizeFloor ?? 0);
  // Omission requests full device resolution. Tiny panels need the protocol minimum instead.
  return pixels > 0 ? Math.max(minStreamDimension, Math.min(maxStreamDimension, Math.ceil(pixels / 64) * 64)) : undefined;
}

/** Resize after sustained shrink or regrowth; live input must drain first. */
function resizeVideo() {
  // Only one resize may be in flight. Measure the latest panel again on reply.
  if (videoResizeTarget !== undefined && videoResizeTimer === undefined) return;
  const needed = videoMaxDimension(true);
  const growing = videoRequestedDimension !== undefined && needed !== undefined && needed > videoRequestedDimension * 1.25 && Math.max(videoCanvas.width, videoCanvas.height) >= videoRequestedDimension - 2;
  const requested = videoRequestedDimension ?? Math.max(videoCanvas.width, videoCanvas.height);
  if (!videoPlayer || needed === undefined || !growing && needed > requested * 0.75) {
    if (videoResizeTimer !== undefined) clearTimeout(videoResizeTimer);
    videoResizeTimer = videoResizeTarget = undefined;
    return;
  }
  if (videoResizeTimer !== undefined && videoResizeTarget === needed) return;
  if (videoResizeTimer !== undefined) clearTimeout(videoResizeTimer);
  videoResizeTarget = needed;
  const generation = videoGeneration;
  videoResizeTimer = setTimeout(() => {
    videoResizeTimer = undefined;
    if (generation !== videoGeneration) return;
    if (videoMaxDimension(true) !== needed || liveTouch || pointerStart || wheel || liveInput?.busy) {
      videoResizeTarget = undefined;
      resizeVideo();
      return;
    }
    const stream = videoPlayer?.stream;
    if (stream?.resizable && stream.streamId) {
      // A replacement stream leaves a gap during which an otherwise valid
      // tap or scroll cannot be sent. Keep this contact and decoder alive.
      videoRequestedDimension = needed;
      void callTool("device_stream_resize", { sessionId: stream.sessionId, streamId: stream.streamId, maxDimension: needed })
        .then(result => {
          // A shared encoder declines the request and keeps its current size.
          if (typeof result.structuredContent?.accepted !== "boolean") throw new Error("The video resize was not confirmed.");
        }).catch(error => {
          if (generation === videoGeneration) showNotice(errorMessage(error), true);
        }).finally(() => {
          if (generation !== videoGeneration) return;
          videoResizeTarget = undefined;
          resizeVideo();
        });
      return;
    }
    // Older servers negotiate dimensions only when opening a stream.
    videoSizeFloor = needed;
    stopVideo();
    schedulePoll();
  }, 500);
}

async function startVideo() {
  const current = session;
  if (!current || !canStreamVideo() || videoStarting || videoPlayer || videoRetryTimer !== undefined || videoFailures >= 4) return;
  if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
    videoFailures = 4;
    lastVideoError = "Live video needs a browser with WebCodecs. Showing still images.";
    videoStatus(lastVideoError, true);
    return;
  }
  const generation = ++videoGeneration;
  videoStarting = true;
  videoSessionId = current.id;
  videoStatus(videoFailures ? "Reconnecting live video…" : "Starting live video…");
  let transport: SimulatorVideoTransport | undefined;
  let format: VideoCodec = "h264";
  try {
    format = h264Fallback ? "h264" : await preferredVideoCodec();
    if (generation !== videoGeneration || session?.id !== current.id || !canStreamVideo()) return;
    const maxDimension = videoMaxDimension();
    videoRequestedDimension = maxDimension;
    const started = performance.now();
    const result = await callTool("device_stream", { sessionId: current.id, codec: format, ...(maxDimension ? { maxDimension } : {}), ...(useVideoRelay && { initialBatch: true }) });
    const stream = result.structuredContent as unknown as SimulatorStream | undefined;
    if (generation !== videoGeneration || session?.id !== current.id || !canStreamVideo()) {
      if (stream?.sessionId === current.id && typeof stream.streamId === "string") stopVideoStream(stream);
      return;
    }
    if (!stream || stream.sessionId !== current.id || typeof stream.url !== "string" || typeof stream.codec !== "string" || !Number.isFinite(stream.fps) || stream.fps <= 0) throw new Error("Sim Stage returned an incomplete video stream.");
    if (stream.format !== undefined && stream.format !== format) throw new Error("Sim Stage returned a different video codec than requested.");
    // Embedded hosts block loopback WebSockets; video stays on the app's MCP bridge.
    if (useVideoRelay) {
      if (typeof stream.streamId !== "string" || !/^[a-f0-9]{48}$/.test(stream.streamId)) throw new Error("Sim Stage returned an incomplete video stream. Reload the updated plugin to reconnect.");
      transport = videoTransport(stream, result._meta?.["sim-stage/video"] !== undefined ? { result, started } : undefined);
    } else socketStream = stream;
    const startedAt = performance.now();
    let previousFrame = -Infinity;
    liveInput = createLiveInput(stream, generation);
    const player = new SimulatorVideoPlayer(videoCanvas, stream, dimensions => {
      if (generation !== videoGeneration || session?.id !== current.id) return;
      const firstFrame = !videoReady || !videoDimensions || videoDimensions.width !== dimensions.width || videoDimensions.height !== dimensions.height;
      if (firstFrame && videoDimensions && !coordinateSpaceMatchesFrame(videoDimensions, dimensions)) {
        cancelGesture();
        invalidateTargets();
      }
      videoDimensions = dimensions;
      if (performance.now() - startedAt > 5000) videoFailures = 0;
      if (firstFrame) {
        videoCanvas.hidden = false;
        screenFrame.hidden = false;
        videoReady = true;
        awaitingFrame = false;
        frameRecovered();
        publish();
        resizeVideo();
        if (!targetsCurrent) scheduleVideoObservation(120);
      }
      // The helper sends frames only when the screen changes, so the measured rate reports motion.
      const now = performance.now();
      // Catch navigation that did not originate here (other viewers and the
      // native simulator). Ignore isolated refreshes and blinking carets.
      if (targetsVisible && session.accessibilityEnabled && now - previousFrame < 120) {
        if (!targetMotion || now >= targetMotion.until) {
          invalidateTargets(false);
          targetMotion = { until: now + motionQuietMs, sampleAt: now + motionSampleMs };
          scheduleVideoObservation(350);
        } else targetMotion.until = now + motionQuietMs;
      }
      previousFrame = now;
      renderedAt.push(now);
      while (renderedAt[0]! < now - 1000) renderedAt.shift();
      if (firstFrame || now - fpsLabelAt >= 1000) {
        fpsLabelAt = now;
        videoFps = renderedAt.length >= 5 ? renderedAt.length : 0;
        videoCodec = stream.format === "hevc" ? "HEVC" : "H.264";
        videoStatus(`Live video · ${videoCodec} · ${videoFps ? `${videoFps} fps` : "idle"}`);
      }
      // A rotated frame must never use the preceding portrait touch coordinates.
      if (firstFrame || capture && !coordinateSpaceMatchesFrame(capture.coordinateSpace, dimensions)) refreshVideoCoordinates();
    }, error => {
      if (generation === videoGeneration) failVideo(error, current.id, format);
    }, transport, videoMetrics?.record);
    videoPlayer = player;
    videoStarting = false;
    player.start();
    scheduleVideoObservation();
  } catch (error) {
    transport?.stop();
    if (generation === videoGeneration) failVideo(error, current.id, format);
  } finally {
    if (generation === videoGeneration) videoStarting = false;
  }
}

function failVideo(error: unknown, sessionId: string, format: VideoCodec) {
  // Replace a working stream immediately. Back off if opening it fails or
  // the replacement breaks before the five-second healthy window.
  const reconnect = videoReady && videoFailures === 0;
  stopVideo();
  if (format === "hevc" && !h264Fallback && !ended && session?.id === sessionId) {
    h264Fallback = true;
    if (canStreamVideo()) videoRetryTimer = setTimeout(() => { videoRetryTimer = undefined; void startVideo(); }, 0);
    else schedulePoll();
    videoStatus("Switching to H.264…");
    return;
  }
  videoFailures++;
  if (ended || session?.id !== sessionId) return;
  const retrying = canStreamVideo() && videoFailures < 4;
  lastVideoError = errorMessage(error);
  if (retrying) videoRetryTimer = setTimeout(() => {
    videoRetryTimer = undefined;
    void startVideo();
  }, reconnect ? 0 : Math.min(5000, 500 * 2 ** (videoFailures - 1)));
  videoStatus(lastVideoError, true);
  schedulePoll();
}

function syncVideo() {
  const simulator = session?.device.kind === "simulator";
  if (!canStreamVideo()) {
    if (videoStarting || videoPlayer || videoRetryTimer !== undefined) stopVideo();
    if (simulator) videoStatus(liveEnabled ? "Live video paused while this viewer is hidden." : "Live video paused.");
    return;
  }
  if (videoSessionId && videoSessionId !== session?.id) stopVideo(true);
  if (videoFailures >= 4) { videoStatus(lastVideoError || "Live video unavailable. Retry to reconnect.", true); return; }
  void startVideo();
}

function canPoll() {
  return !ended && initialized && liveEnabled && !document.hidden && visible && !busy && !frameRequest && !pointerStart && !liveTouch && !wheel && !stillWheel && (!settingsOpen || awaitingFrame || snapshot.refreshing);
}

function liveInputReady() {
  return canInteract() && !!liveInput && videoReady && !liveInputError && !videoCanvas.hidden && canStreamVideo();
}

function createLiveInput(stream: SimulatorStream, generation: number) {
  const active = () => videoGeneration === generation && !ended;
  return new ViewerInput(
    async (events, sequence) => {
      const result = await callTool("device_input", { sessionId: stream.sessionId, ...(stream.streamId && { streamId: stream.streamId, sequence }), events });
      if (result.structuredContent?.delivered !== events.length) throw new Error("The simulator did not confirm all input. Check the screen before trying again.");
    },
    error => {
      if (!active() || liveInputError) return;
      liveInputError = errorMessage(error);
      cancelGesture();
      scheduleVideoObservation(300);
      publish();
    },
    () => {
      if (!active()) return;
      cancelGesture();
      showNotice("Input paused too long. Check the screen and try again.", true);
    },
    () => { if (active()) scheduleVideoObservation(300); },
  );
}

function eventTime(event: PointerEvent) {
  return Number.isFinite(event.timeStamp) && event.timeStamp > 0 ? event.timeStamp : performance.now();
}

function placeGestureMark(event: PointerEvent, point?: Point, second?: Point) {
  const frame = screenFrame.getBoundingClientRect();
  gestureMark.style.left = `${point ? point.x * frame.width : event.clientX - frame.left}px`;
  gestureMark.style.top = `${point ? point.y * frame.height : event.clientY - frame.top}px`;
  if (point && second) {
    gestureMark.style.setProperty("--second-x", `${(second.x - point.x) * frame.width}px`);
    gestureMark.style.setProperty("--second-y", `${(second.y - point.y) * frame.height}px`);
  }
  gestureMark.setAttribute("data-two", String(!!second));
  gestureMark.hidden = false;
}

function releasePointer() {
  const id = liveTouch?.id ?? pointerStart?.id;
  const second = liveTouch?.second?.id;
  liveTouch = pointerStart = undefined;
  gestureMark.hidden = true;
  if (id !== undefined && screenFrame.hasPointerCapture(id)) screenFrame.releasePointerCapture(id);
  if (second !== undefined && screenFrame.hasPointerCapture(second)) screenFrame.releasePointerCapture(second);
}

function cancelGesture() {
  releasePointer();
  wheel?.stop(false);
  if (stillWheel) clearTimeout(stillWheel.timer);
  stillWheel = undefined;
  liveInput?.cancel();
}

function sendTouch(event: PointerEvent, type: "down" | "move" | "up") {
  const touch = liveTouch;
  if (!touch) return;
  const rect = videoCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height || !liveInputReady()) { cancelGesture(); return; }
  const points = type === "move" ? event.getCoalescedEvents?.() : undefined;
  for (const sample of points?.length ? points : [event]) {
    if (touch !== liveTouch) return;
    if (type === "move" && touch.tapStart && movedPastTap(touch.tapStart, sample)) touch.tapStart = undefined;
    if (event.pointerId === touch.second?.id) touch.second.point = normalizedPoint(sample, rect);
    else touch.point = normalizedPoint(sample, rect);
    const point = touch.point;
    const second = touch.paired ? pairedTouch(point, touch.origin, touch.parallel) : touch.second?.point;
    if (type === "up") releasePointer();
    else if (!points?.length || sample === points.at(-1)) placeGestureMark(event, point, second);
    liveInput!.push({ type, ...point, second }, eventTime(sample));
  }
}

function schedulePoll() {
  stopPolling();
  syncVideo();
  // Keep stills available during reconnect as well as after final failure.
  if (session?.device.kind === "simulator" && (videoReady || !videoFailures)) return;
  if (!canPoll()) return;
  // With a session, request the next frame as soon as the last one lands; back off after failures.
  const delay = !session ? 3000 : frameFailure ? Math.min(5000, 1000 * frameFailure.count) :
    targetsVisible && session.accessibilityEnabled && targetsCurrent ? 350 : 60;
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    void refreshLive();
  }, delay);
}

async function run(operation: () => Promise<void>, message?: string) {
  if (busy || ended) return false;
  const attached = attachment;
  busy = true;
  frameGeneration++;
  cancelFrame();
  stopPolling();
  updateControls();
  if (message) showNotice(message);
  try {
    await operation();
    return attached === attachment && !ended;
  } catch (error) {
    if (attached === attachment && !ended) showNotice(errorMessage(error), true);
    return false;
  } finally {
    if (attached !== attachment) return false;
    busy = false;
    updateControls();
    schedulePoll();
    startPendingSwitch();
  }
}

function applyHub(next: HubState) {
  hub = next;
  const selected = session?.device.id ?? selectedDeviceId;
  if (session) {
    const retained = hub.sessions.find(item => item.id === session!.id);
    if (retained) selectSession(retained);
    else clearSession();
  }
  if (!session && !connection && (!manuallyDisconnected || freshFocus(next.focus))) {
    const focus = next.focus;
    const focused = focus && hub.sessions.find(item => item.device.id === focus.deviceId);
    const matching = hub.sessions.filter(item => item.device.id === selected);
    const nextSession = focused ?? (matching.length === 1 ? matching[0] : hub.sessions.length === 1 ? hub.sessions[0] : undefined);
    if (nextSession) selectSession(nextSession);
  }
  selectedDeviceId = session?.device.id ?? (hub.devices.some(item => item.id === selected) ? selected : "");
  if (!selectedDeviceId) {
    const available = hub.devices.filter(item => item.available);
    if (available.length === 1) selectedDeviceId = available[0]!.id;
  }
  updateControls();
  if (!session) showNotice(hub.devices.some(item => item.available) ? "Ready to connect." : "Connect an Apple device or install a Simulator runtime to begin.");
  schedulePoll();
}

function selectSession(next: Session) {
  if (session?.id !== next.id) {
    h264Fallback = false;
    lifecycle++;
    stopVideo(true);
    capture = undefined;
    screenImage = undefined;
    pointerStart = undefined;
    gestureMark.hidden = true;
    screen.removeAttribute("src");
    screenFrame.hidden = true;
    observedSettings = {};
  }
  session = next;
  selectedDeviceId = next.device.id;
  retiredSessionIds.delete(next.id);
  updateControls();
  schedulePoll();
}

function clearSession() {
  if (session) retiredSessionIds.add(session.id);
  lifecycle++;
  stopVideo(true);
  stopPolling();
  session = undefined;
  capture = undefined;
  screenImage = undefined;
  observedSettings = {};
  pointerStart = undefined;
  gestureMark.hidden = true;
  screen.removeAttribute("src");
  screenFrame.hidden = true;
  publish({ videoMessage: "", videoError: false });
  schedulePoll();
}

function applyConnection(result: ToolResult) {
  const value = resultData(result);
  const connected = sessionSchema.parse(value);
  busyDevice = undefined;
  manuallyDisconnected = false;
  if (!value?.observation) throw new Error("Sim Stage returned an incomplete connection observation.");
  hub = {
    ...hub,
    devices: [...hub.devices.filter(device => device.id !== connected.device.id), connected.device],
    sessions: [...hub.sessions.filter(item => item.id !== connected.id), connected],
  };
  selectSession(connected);
  applyCapture({ ...result, _meta: { ...result._meta, [DATA_META_KEY]: value.observation } });
}

function applyCapture(result: ToolResult, epoch = lifecycle, settled = true, observedAt?: number) {
  if (ended || epoch !== lifecycle) return;
  const structured = resultData(result) as unknown as CaptureState | undefined;
  const hierarchy = result._meta?.[HIERARCHY_META_KEY];
  const next = structured && typeof hierarchy === "string" ? { ...structured, hierarchy } : structured;
  const image = result.content.find(item => item.type === "image" && (item.mimeType === "image/png" || item.mimeType === "image/jpeg"));
  if (!next?.session || !next.coordinateSpace) throw new Error("Sim Stage returned an incomplete screen capture.");
  if (retiredSessionIds.has(next.session.id)) return;
  if (session && next.session.id !== session.id) return;
  if (!session) selectSession(sessionSchema.parse(next.session));
  if (capture && (!liveEnabled || document.hidden || !visible)) return;
  if (!next.session.accessibilityEnabled) targetMotion = undefined;
  if (next.settled === false) settled = false;
  let stable = !targetMotion;
  if (targetMotion && observedAt !== undefined) {
    if (observedAt >= targetMotion.until) {
      targetMotion = undefined;
      stable = true;
    } else {
      // The server changes the snapshot ID with the app, controls or geometry.
      const now = performance.now();
      stable = now < targetMotion.until && next.snapshot !== undefined && next.snapshot === targetMotion.snapshot;
      targetMotion.snapshot = next.snapshot;
      targetMotion.sampleAt = now + motionSampleMs;
      scheduleVideoObservation(Math.max(0, Math.ceil(targetMotion.until - now)));
    }
  }
  const ready = stable && settled && !!next.hierarchy && !liveTouch && !wheel && !liveInput?.busy;
  if (!next.screenshot || !image || image.type !== "image") {
    // Video already owns the pixels. Do not re-encode and transfer a full
    // screenshot just to update accessibility targets.
    if (!videoReady || !capture) throw new Error("Sim Stage could not refresh the screen.");
    session = next.session;
    capture = next;
    targetsCurrent = ready;
    if (!targetMotion && observedAt === undefined) scheduleVideoObservation(settled ? 5000 : 300);
    publish();
    return;
  }
  session = next.session;
  capture = next;
  targetsCurrent = ready;
  if (next.settings) observedSettings = next.settings;
  if (screenImage?.data !== image.data || image.mimeType !== screenImage.mimeType) {
    screenImage = { type: "image", data: image.data, mimeType: image.mimeType as ScreenImage["mimeType"] };
    screen.src = `data:${image.mimeType};base64,${image.data}`;
  }
  screen.width = next.screenshot.width;
  screen.height = next.screenshot.height;
  screen.alt = `${next.session.device.name} screen captured ${new Date(next.capturedAt).toLocaleTimeString()}`;
  if (!videoReady) {
    videoCanvas.hidden = true;
    videoDimensions = undefined;
    awaitingFrame = false;
  }
  screenFrame.hidden = false;
  if (!targetMotion) scheduleVideoObservation(settled ? 5000 : 300);
  publish({ refreshing: !settled && !videoReady });
}

async function captureCurrent(epoch = lifecycle, accessibilityEnabled?: boolean, background = false) {
  const current = session;
  const generation = frameGeneration;
  if (!current || epoch !== lifecycle || ended) return;
  const metadataOnly = videoReady && capture && (background || accessibilityEnabled !== undefined);
  const observedAt = background ? performance.now() : undefined;
  // A refresh after invalidation needs a fresh observation. Background
  // reads may otherwise reuse an action result from mid-transition.
  const reuse = background && targetsCurrent && !targetMotion;
  const result = await callTool("device_capture", { sessionId: current.id, resolution: "full", screenshot: metadataOnly ? "never" : "always", ...(reuse ? { background: true } : {}), ...(accessibilityEnabled === undefined ? {} : { accessibilityEnabled }) });
  if (generation !== frameGeneration) return;
  applyCapture(result, epoch, true, observedAt);
}

async function refreshCapture() {
  if (!session || !liveEnabled && capture) return;
  await run(() => captureCurrent(), "Refreshing screen…");
}

async function refreshLive() {
  if (!canPoll()) return;
  if (session?.device.kind === "simulator" && (videoReady || !videoFailures)) { syncVideo(); return; }
  if (!session) {
    await run(async () => {
      const result = await callTool("sim_stage_status", {});
      applyHub(resultData(result) as unknown as HubState);
    });
    return;
  }
  await streamFrame(session);
}

/** When the viewer opened, or last chose or followed a device; it follows only later focus changes. */
let focusHandledAt = new Date().toISOString();

function freshFocus(focus?: DeviceFocus): focus is DeviceFocus {
  if (!focus || focus.at <= focusHandledAt) return false;
  if (focus.deviceId !== cancelledDeviceId) return true;
  // Consume the late completion once. A later deliberate agent connection
  // to the same device should still be followed.
  cancelledDeviceId = undefined;
  focusHandledAt = focus.at;
  return false;
}

/** Follows the device the agent connected most recently, through this server. */
function followFocus(focus?: DeviceFocus) {
  if (!session || ended || disconnecting || connection || !liveEnabled || !freshFocus(focus) || focus.deviceId === session.device.id) return;
  focusHandledAt = focus.at;
  requestSwitch(focus.deviceId, `Following the agent to ${focus.deviceName}…`);
}

let pendingSwitch: { deviceId: string; message: string } | undefined;
/** Switches once the current operation, such as the read that reported the focus, has finished. */
function requestSwitch(deviceId: string, message: string) {
  pendingSwitch = { deviceId, message };
  if (!busy) startPendingSwitch();
}
function startPendingSwitch() {
  const next = pendingSwitch;
  if (!next || ended) return;
  pendingSwitch = undefined;
  const epoch = lifecycle;
  queueMicrotask(() => {
    if (epoch === lifecycle && liveEnabled && visible && !document.hidden) void connectDevice(next.deviceId, false, next.message);
  });
}

/** Pair stills with their own tree while inspecting. The lightweight JPEG
 * path doesn't carry refs and must never inherit them from a prior screen. */
async function streamFrame(current: Session) {
  const epoch = lifecycle;
  const generation = frameGeneration;
  const inspect = targetsVisible && current.accessibilityEnabled;
  const request = frameRequest = new AbortController();
  try {
    const result = await callTool(inspect ? "device_capture" : "device_frame", inspect ? { sessionId: current.id, resolution: "full", screenshot: "always" } : { sessionId: current.id }, request.signal);
    const image = result.content.find(item => item.type === "image");
    if (image?.type === "image" && image.data !== screenImage?.data) {
      // Decode off-screen first so swapping the visible image never flashes.
      const decoder = new Image();
      decoder.src = `data:${image.mimeType};base64,${image.data}`;
      await decoder.decode();
    }
    if (generation !== frameGeneration || epoch !== lifecycle || busy || videoReady || !liveEnabled) return;
    applyCapture(result, epoch);
    followFocus(resultData(result)?.focus as DeviceFocus | undefined);
    frameRecovered();
  } catch (error) {
    if (request.signal.aborted || epoch !== lifecycle || generation !== frameGeneration || ended || videoReady) return;
    frameFailure = { count: (frameFailure?.count ?? 0) + 1, message: errorMessage(error) };
    awaitingFrame = true;
    cancelGesture();
    if (!ended && session) showNotice(frameFailure.message, true);
  } finally {
    if (request !== frameRequest) return;
    frameRequest = undefined;
    schedulePoll();
  }
}

export async function performAction(action: DeviceAction) {
  if (!session || !canInteract()) return false;
  if ("element" in action && action.element?.ref && !snapshot.targetsReady) return false;
  // Xcode's Home takes seconds; the simulator's own button responds in one frame.
  if (action.type === "button" && action.button === "home" && liveInputReady()) {
    if (liveTouch || wheel) cancelGesture();
    keyboard?.cancel();
    invalidateTargets();
    liveInput!.push({ type: "home" }, performance.now());
    return true;
  }
  const current = session;
  const epoch = lifecycle;
  return run(async () => {
    invalidateTargets();
    const generation = frameGeneration;
    // A launch can show the previous app's controls over a blank screen.
    // Wait for the foreground app before handing the controls back.
    const launching = action.type === "openSettings" || action.type === "launchApp";
    try {
      const result = await callTool("device_action", { sessionId: current.id, action, ...("element" in action && action.element?.ref ? { snapshot: capture?.snapshot } : {}), settle: launching, resolution: "full", screenshot: "always" });
      if (generation === frameGeneration) applyCapture(result, epoch, false);
    } catch (error) {
      invalidateFailedStill(epoch);
      throw error;
    } finally {
      if (epoch === lifecycle) scheduleVideoObservation(300);
    }
  }, action.type === "openSettings" ? "Opening Settings…" : "Sending input…");
}

export async function changeSettings(settings?: DeviceSettings) {
  if (!session || (settings && !canInteract())) return false;
  const current = session;
  const epoch = lifecycle;
  return run(async () => {
    if (settings) invalidateTargets();
    const generation = frameGeneration;
    try {
      const result = await callTool("device_settings", { sessionId: current.id, ...(settings ? { settings } : {}), resolution: "full", screenshot: "always" });
      if (generation === frameGeneration) applyCapture(result, epoch);
    } catch (error) {
      if (settings) invalidateFailedStill(epoch);
      throw error;
    }
  }, settings ? "Applying device settings…" : "Refreshing device settings…");
}

function applyTheme(context: ReturnType<App["getHostContext"]>) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  // ChatGPT reports its floating composer as a bottom inset; controls must stay clear of it.
  if (context?.safeAreaInsets) {
    for (const side of ["top", "right", "bottom", "left"] as const) {
      document.documentElement.style.setProperty(`--safe-${side}`, `${Math.max(0, context.safeAreaInsets[side] ?? 0)}px`);
    }
  }
}

function syncAttachment() {
  if (preview) return;
  const current = extensions.modelContext?.getCurrent();
  if (current === undefined) return;
  attachedAt = current && typeof current.structuredContent?.capturedAt === "string" ? current.structuredContent.capturedAt : undefined;
  publish({ attachmentStatus: current === null ? "Attach a screen to your next message." : attachmentLabel(), attached: current !== null });
}

function attachmentLabel() {
  return attachedAt ? `Screen from ${new Date(attachedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })} attached to your next message.` : "Screen attached to your next message.";
}

export async function attachScreen() {
  if (!session || !capture || !screenImage || !contextEnabled || !canInteract()) return;
  const epoch = lifecycle;
  await run(async () => {
    // The decoded canvas is newer than the last observation; attachments need a fresh still.
    if (session?.device.kind === "simulator") {
      const generation = frameGeneration;
      await captureCurrent(epoch);
      if (generation !== frameGeneration) throw new Error("The screen changed. Attach it again.");
    }
    if (epoch !== lifecycle || !capture || !screenImage || !canInteract()) return;
    const currentCapture = capture;
    const currentImage = screenImage;
    const payload: Parameters<App["updateModelContext"]>[0] = {
      content: [
        { type: "text", text: `${currentCapture.session.device.name} (${currentCapture.session.device.kind}) captured ${currentCapture.capturedAt}. Coordinate space: ${currentCapture.coordinateSpace.width} × ${currentCapture.coordinateSpace.height}.${currentCapture.hierarchy ? `\n\nAccessibility hierarchy:\n${currentCapture.hierarchy}` : ""}` },
        currentImage,
      ],
      structuredContent: { sessionId: currentCapture.session.id, deviceId: currentCapture.session.device.id, capturedAt: currentCapture.capturedAt, coordinateSpace: currentCapture.coordinateSpace },
    };
    const modelContext = extensions.modelContext;
    let attached = false;
    if (modelContext) attached = Boolean(await modelContext.update(payload));
    else await app.updateModelContext(payload);
    if (epoch !== lifecycle || ended) return;
    attachedAt = attached ? currentCapture.capturedAt : undefined;
    publish({ attachmentStatus: attached ? attachmentLabel() : "Screen sent. Host attachment status is unavailable.", attached });
    showNotice("Current screen sent to conversation context.");
  }, "Attaching current screen…");
}

function receiveResult(result: ToolResult) {
  if (ended) return;
  if (result.isError) {
    if (result._meta?.errorCode === "DEVICE_BUSY" && Array.isArray(result._meta.choices) && result._meta.choices.includes("share-control") && typeof result._meta.deviceId === "string") busyDevice = { deviceId: result._meta.deviceId };
    if (result._meta?.errorCode === "SESSION_EXPIRED" && result._meta.sessionId === session?.id) clearSession();
    showNotice(resultError(result), true);
    return;
  }
  const value = resultData(result);
  if (value && Array.isArray(value.devices) && Array.isArray(value.sessions) && Array.isArray(value.warnings)) {
    applyHub(value as unknown as HubState);
    if (initialized && session && !capture) void refreshCapture();
  } else if (value?.session && value?.screenshot && (!capture || !awaitingFrame)) {
    // An unsolicited tool result can predate both the live frame and a
    // newer local gesture. Only a new viewer observation can restore refs.
    const external = videoReady && (value.session as Session).id === session?.id;
    if (external) invalidateTargets(false);
    try { applyCapture(result, lifecycle, !external); } catch (error) { showNotice(errorMessage(error), true); }
  } else if (value?.disconnected === true && value.sessionId === session?.id) {
    clearSession();
    showNotice("Disconnected. The device remains available.");
  } else {
    const connected = sessionSchema.safeParse(value);
    if (connected.success && (!capture || !awaitingFrame)) {
      applyConnection(result);
    }
  }
  schedulePoll();
}

type NewSimulator = { deviceType: string; name?: string; runtime?: string };
let cancelledDeviceId: string | undefined;

async function openDevice(id: string, share: boolean, message: string, create?: NewSimulator) {
  if (busy || connection || ended || !initialized) return false;
  cancelGesture();
  keyboard?.cancel();
  busyDevice = pendingSwitch = undefined;
  selectedDeviceId = id;
  const request = connection = new AbortController();
  const connected = await run(async () => {
    try {
      if (create) {
        // Separate creation and boot so a cancelled chooser never starts an
        // additional operation, and a failed boot still leaves a selectable device.
        const created = await callTool("simulator_create", { ...create, connect: false }, request.signal);
        const device = deviceSchema.parse(resultData(created)?.device);
        hub = { ...hub, devices: [...hub.devices, device] };
        selectedDeviceId = id = device.id;
        showNotice(`Starting ${device.name}…`);
      }
      const result = await callTool("device_connect", { deviceId: id, ...(share ? { share: true } : {}) }, request.signal);
      if (ended || request.signal.aborted) return;
      focusHandledAt = new Date().toISOString();
      if (cancelledDeviceId === id) cancelledDeviceId = undefined;
      applyConnection(result);
    } catch (error) {
      if (!request.signal.aborted) throw error;
      if (!ended && connection === request) {
        if (session) selectedDeviceId = session.device.id;
        showNotice("Stopped waiting for the device.");
      }
    } finally {
      if (connection === request) connection = undefined;
    }
  }, message);
  return connected && !request.signal.aborted;
}

export function connectDevice(id: string, share = false, message?: string) {
  const device = hub.devices.find(item => item.id === id);
  return openDevice(id, share, message ?? (device?.state === "Shutdown" ? `Starting ${device.name}…` : "Connecting…"));
}

export function createDevice(options: NewSimulator) {
  return openDevice("", false, "Creating simulator…", options);
}

export function canDeleteSimulator(state: ViewerState, device: Device) {
  return device.kind === "simulator" && device.createdByHub === true && device.ownedByInstance === true && !device.abandoned
    && (!device.creationOwner || device.creationOwner.id === state.hub.instance?.id)
    && device.id !== state.session?.device.id && device.id !== state.busyDevice?.deviceId
    && !state.hub.sessions.some(item => item.device.id === device.id)
    && !state.hub.elsewhere?.some(item => item.deviceId === device.id);
}

export function deleteSimulator(confirmed: Device) {
  return run(async () => {
    // The inventory can change while the confirmation is open. The server also
    // checks ownership and refuses newly connected sessions under its device lock.
    const device = hub.devices.find(item => item.id === confirmed.id);
    if (!initialized || !device || !canDeleteSimulator(snapshot, device) ||
        device.name !== confirmed.name || device.runtime !== confirmed.runtime) {
      throw new Error("The simulator changed or is in use. Refresh the device list.");
    }
    const result = resultData(await callTool("simulator_delete", { deviceId: device.id, requireDisconnected: true }));
    if (result?.deleted !== true || result.deviceId !== device.id) {
      throw new Error("Deletion could not be confirmed. Refresh the device list.");
    }
    hub = {
      ...hub, devices: hub.devices.filter(item => item.id !== device.id),
      focus: hub.focus?.deviceId === device.id ? undefined : hub.focus,
    };
    if (selectedDeviceId === device.id) selectedDeviceId = session?.device.id ?? "";
    showNotice(`Deleted ${device.name}.`);
  }, "Deleting simulator…");
}

export function cancelConnection() {
  if (!connection) return;
  // Boot can continue in CoreSimulator. Don't auto-follow the focus that
  // a late completion would otherwise send back to this viewer.
  cancelledDeviceId = selectedDeviceId;
  if (!session) manuallyDisconnected = true;
  connection.abort(new Error("Stopped waiting for the device."));
}

export async function toggleConnection(share = false) {
  if (!session) return connectDevice(selectedDeviceId, share);
  const current = session;
  return run(async () => {
    disconnecting = true;
    stopVideo();
    try {
      await callTool("device_disconnect", { sessionId: current.id });
      focusHandledAt = new Date().toISOString();
      manuallyDisconnected = true;
      clearSession();
      hub = { ...hub, sessions: hub.sessions.filter(item => item.id !== current.id) };
      showNotice("Disconnected. The device remains available.");
    } finally { disconnecting = false; }
  }, "Disconnecting device…");
}

export async function scanDevices() {
  await run(async () => {
    const result = await callTool("sim_stage_status", {});
    applyHub(resultData(result) as unknown as HubState);
    if (session && !capture) await captureCurrent();
    else if (session) showNotice("Device list refreshed.");
  }, "Finding devices…");
}

export function setLive(value: boolean) {
  if (value === liveEnabled) return;
  liveEnabled = value;
  videoFailures = 0;
  if (!value) freeze();
  else if (session) {
    awaitingFrame = true;
    invalidateTargets();
  }
  publish();
  schedulePoll();
}

function freeze() {
  // A rapid resume must not revive a suspended replay on the same device.
  lifecycle++;
  coordinateRefreshPending = false;
  awaitingFrame = true;
  pendingSwitch = undefined;
  cancelFrame();
  invalidateTargets();
  cancelGesture();
  keyboard?.cancel();
}

function visibilityChanged() {
  if (document.hidden || !visible) freeze();
  schedulePoll();
  publish();
}

export function retryVideo() {
  if (videoRetryTimer !== undefined || !liveEnabled || ended) return;
  videoFailures = 0;
  h264Fallback = false;
  stopVideo();
  schedulePoll();
}

export function retryInput() {
  if (!liveInputError || !canInteract()) return;
  liveInputError = undefined;
  retryVideo();
  publish();
}

export async function setAccessibility(requested: boolean) {
  if (!canInteract()) return false;
  const epoch = lifecycle;
  await run(() => captureCurrent(epoch, requested), requested ? "Reading accessibility tree…" : "Disabling accessibility tree…");
}

export function setInspectorMode(value: boolean, onPick?: typeof pickElement) {
  inspecting = value;
  pickElement = onPick;
}

export function setStepRecorder(handler?: (point: Point) => void) {
  if (pointerStart?.target?.kind === "step") {
    cancelGesture();
    schedulePoll();
  }
  recordStep = handler;
}

export function setSettingsOpen(value: boolean) { settingsOpen = value; schedulePoll(); }

export { refreshCapture };

function devicePoint(event: MouseEvent) {
  const rect = (videoCanvas.hidden ? screen : videoCanvas).getBoundingClientRect();
  if (!capture || !rect.width || !rect.height) return undefined;
  if (!videoCanvas.hidden && videoDimensions && !coordinateSpaceMatchesFrame(capture.coordinateSpace, videoDimensions)) {
    refreshVideoCoordinates();
    return undefined;
  }
  return screenToDevicePoint({ x: event.clientX, y: event.clientY }, rect, capture.coordinateSpace);
}

const removers: (() => void)[] = [];
function listen(target: EventTarget, name: string, listener: EventListener) {
  target.addEventListener(name, listener);
  removers.push(() => target.removeEventListener(name, listener));
}
function listenScreen<K extends keyof HTMLElementEventMap>(name: K, listener: (event: HTMLElementEventMap[K]) => void) {
  listen(screenFrame, name, listener as EventListener);
}
function scrollScreen(event: WheelEvent) {
  if (event.ctrlKey || event.metaKey || event.defaultPrevented || screenFrame.dataset?.pan === "true" ||
      !canInteract() || inspecting || liveTouch || pointerStart) return;
  const rect = (videoCanvas.hidden ? screen : videoCanvas).getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const delta = wheelPixels(event, rect);
  if (!delta.x && !delta.y) return;
  event.preventDefault();
  if (liveInputReady()) {
    if (!capture || !devicePoint(event)) return;
    wheel ??= new WheelDrag(rect, event, capture.coordinateSpace.width / rect.width, (type, point) => {
      if (type === "down") invalidateTargets();
      liveInput!.push({ type, ...point }, performance.now());
    }, () => { wheel = undefined; });
    wheel.add(delta);
    return;
  }
  // Xcode can accept only one scroll command at a time. Group the trackpad
  // burst and never replay deltas while another screen is being loaded.
  if (busy) return;
  const point = devicePoint(event);
  if (!point) return;
  if (stillWheel) {
    clearTimeout(stillWheel.timer);
    delta.x += stillWheel.delta.x;
    delta.y += stillWheel.delta.y;
  }
  stopPolling();
  const generation = frameGeneration;
  stillWheel = { delta, timer: setTimeout(() => {
    stillWheel = undefined;
    const vertical = Math.abs(delta.y) >= Math.abs(delta.x);
    const direction = vertical ? delta.y > 0 ? "down" : "up" : delta.x > 0 ? "right" : "left";
    const distance = Math.abs(vertical ? delta.y / rect.height : delta.x / rect.width);
    if (!distance || generation !== frameGeneration || !canInteract() || busy) { schedulePoll(); return; }
    void performAction({ type: "scroll", ...point, direction, distance: Math.min(1, Math.max(0.1, distance)) });
  }, 80) };
}

function bindScreen() {
  let stillAction: Promise<boolean> | undefined;
  keyboard = bindKeyboard(screenFrame, {
    session: () => canInteract() && !inspecting && screenFrame.dataset?.pan !== "true" && session?.device.kind === "simulator" ? session.id : undefined,
    send: async (sessionId, input, active, signal) => {
      // In still mode the click is sent on release, and can take longer
      // than the first keystroke. Wait for it to focus the intended field.
      if (pointerStart || stillWheel) throw new Error("Finish the gesture before typing.");
      if (stillAction && !await stillAction || liveInput && !await liveInput.released()) {
        throw new Error("The gesture was interrupted. Check the screen before typing.");
      }
      if (!active()) return;
      if (input.type !== "getClipboard" && input.type !== "sendClipboard") invalidateTargets();
      const streamId = videoPlayer?.stream.streamId;
      const result = await callTool("device_keyboard", { sessionId, input, ...(streamId && { streamId }) }, signal);
      return result.structuredContent?.text as string | undefined;
    },
    changed: () => {
      scheduleVideoObservation(200);
      if (!videoReady) schedulePoll();
    },
    error: message => showNotice(message, true),
  });
  listenScreen("pointerdown", event => {
    if (event.defaultPrevented || event.button !== 0 || screenFrame.dataset?.pan === "true") return;
    // A rejected pointer must not focus the frame via the browser's default
    // action, or keep sending new keystrokes to the previous insertion point.
    event.preventDefault();
    keyboard?.cancel();
    if (!canInteract() || pointerStart) return;
    if (liveTouch) {
      if (event.pointerType !== "touch" || liveTouch.paired || liveTouch.second || event.pointerId === liveTouch.id) return;
      liveTouch.tapStart = undefined;
      liveTouch.second = { id: event.pointerId, point: liveTouch.point };
      screenFrame.setPointerCapture(event.pointerId);
      sendTouch(event, "move");
      return;
    }
    if (wheel || stillWheel) cancelGesture();
    const kind = inspecting ? "inspect" : recordStep && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey ? "step" : undefined;
    if (!kind && liveInputReady() && !(event.shiftKey && !event.altKey)) {
      const rect = videoCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      invalidateTargets();
      const origin = normalizedPoint(event, rect);
      liveTouch = { id: event.pointerId, origin, point: origin, paired: event.altKey, parallel: event.shiftKey, tapStart: event.altKey ? undefined : event };
      screenFrame.setPointerCapture(event.pointerId);
      sendTouch(event, "down");
      return;
    }
    if (busy) return;
    if (kind && (!snapshot.targetsReady || capture?.snapshot === undefined)) {
      if (kind === "step") showNotice("Wait for the current controls before tapping.", true);
      return;
    }
    const point = devicePoint(event);
    if (!point || !capture) return;
    stopPolling();
    if (!kind) invalidateTargets();
    pointerStart = new StillGesture(event, point, capture.coordinateSpace, kind ? { kind, snapshot: capture.snapshot! } : undefined);
    screenFrame.setPointerCapture(event.pointerId);
    placeGestureMark(event);
  });
  listenScreen("pointermove", event => {
    if (liveTouch?.id === event.pointerId || liveTouch?.second?.id === event.pointerId) { sendTouch(event, "move"); return; }
    if (pointerStart?.id !== event.pointerId) return;
    const point = devicePoint(event);
    if (point) pointerStart.record(event, point);
    placeGestureMark(event);
  });
  listenScreen("pointerup", event => {
    if (liveTouch?.id === event.pointerId) {
      // Register before the up, which can synchronously expire a slow batch.
      if (event.isPrimary !== false && liveTouch.tapStart && !movedPastTap(liveTouch.tapStart, event)) void keyboard?.afterTap(liveInput!.released());
      sendTouch(event, "up");
      return;
    }
    if (liveTouch?.second?.id === event.pointerId) {
      liveTouch.second = undefined;
      if (screenFrame.hasPointerCapture(event.pointerId)) screenFrame.releasePointerCapture(event.pointerId);
      placeGestureMark(event, liveTouch.point);
      liveInput!.push({ type: "move", ...liveTouch.point }, eventTime(event));
      return;
    }
    const start = pointerStart;
    if (!start || start.id !== event.pointerId) return;
    releasePointer();
    const end = devicePoint(event);
    try {
      if (!end || !canInteract() || (start.target?.kind === "inspect") !== inspecting || start.bounds.width !== capture?.coordinateSpace.width ||
          start.bounds.height !== capture.coordinateSpace.height) return;
      const action = start.finish(event, end, session?.device.kind === "simulator" && !liveInputError);
      if (action) {
        const sent = stillAction = performAction(action);
        if (action.type === "tap" && event.isPrimary !== false) void keyboard?.afterTap(sent);
        void sent.finally(() => { if (stillAction === sent) stillAction = undefined; });
      } else if (start.target && start.isTap) {
        if (!snapshot.targetsReady || start.target.snapshot !== capture.snapshot) throw new Error("The screen changed. Check the target and tap again.");
        if (start.target.kind === "step") recordStep?.(end);
        else pickElement?.(end);
      }
    } catch (error) {
      showNotice(errorMessage(error), true);
    } finally {
      schedulePoll();
    }
  });
  function lostPointer(event: PointerEvent) {
    if (event.pointerId !== liveTouch?.id && event.pointerId !== liveTouch?.second?.id && event.pointerId !== pointerStart?.id) return;
    cancelGesture();
    schedulePoll();
  }
  listenScreen("pointercancel", lostPointer);
  listenScreen("lostpointercapture", lostPointer);
  listenScreen("wheel", scrollScreen);
  listenScreen("contextmenu", event => event.preventDefault());
  listen(window, "blur", () => {
    keyboard?.cancel();
    cancelGesture();
    schedulePoll();
  });
  listen(document, "visibilitychange", visibilityChanged);
}

let observer: IntersectionObserver | undefined;
function endView() { disposeAttachment?.(); }

function resetAttachment() {
  selectedDeviceId = "";
  liveEnabled = true;
  inspecting = settingsOpen = awaitingFrame = targetsCurrent = targetsVisible = false;
  targetMotion = undefined;
  connection = undefined;
  cancelledDeviceId = undefined;
  pickElement = recordStep = undefined;
  hub = { devices: [], sessions: [], warnings: [] };
  session = capture = screenImage = undefined;
  busy = initialized = ended = disconnecting = false;
  visible = true;
  pointerStart = undefined;
  coordinateRefreshPending = false;
  contextEnabled = false;
  busyDevice = undefined;
  manuallyDisconnected = false;
  observedSettings = {};
  attachedAt = undefined;
  lastActivityId = undefined;
  retiredSessionIds.clear();
  resetStream();
  h264Fallback = false;
  pendingSwitch = undefined;
  focusHandledAt = new Date().toISOString();
  snapshot = initialState();
}

/** The mounted surface owns this attachment, including host setup and cleanup. */
export function initializeViewer(nodes: { root: HTMLElement; screen: HTMLImageElement; canvas: HTMLCanvasElement; frame: HTMLElement; gesture: HTMLElement }) {
  disposeAttachment?.();
  Object.assign(window, { __SIM_STAGE_VIDEO_DIAGNOSTICS__: getVideoDiagnostics });
  const attached = ++attachment;
  lifecycle++;
  frameGeneration++;
  resetAttachment();
  root = nodes.root; screen = nodes.screen; videoCanvas = nodes.canvas; screenFrame = nodes.frame; gestureMark = nodes.gesture;
  videoCanvas.hidden = screenFrame.hidden = gestureMark.hidden = true;
  screen.removeAttribute("src");
  preview = (window as PreviewWindow).__SIM_STAGE_PREVIEW__ === true;
  useVideoRelay = !preview || new URLSearchParams(window.location.search).get("transport") === "mcp";
  const currentApp = app = new App({ name: "sim-stage", version }, {}, { autoResize: false });
  extensions = new OpenAIExtensions(app);
  const active = () => attached === attachment && !ended;
  bindScreen();
  if (typeof ResizeObserver !== "undefined") {
    const resize = new ResizeObserver(() => { if (active()) resizeVideo(); });
    resize.observe(screenFrame);
    resize.observe(root);
    removers.push(() => resize.disconnect());
  }
  observer = new IntersectionObserver(entries => { if (active()) { visible = entries.some(entry => entry.isIntersecting); visibilityChanged(); } });
  observer.observe(root);
  listen(window, "pagehide", endView);
  listen(window, "beforeunload", endView);
  const toolresult = (result: ToolResult) => { if (active()) receiveResult(result); };
  const cancelled = ({ reason }: { reason?: string }) => { if (active()) showNotice(reason ?? "Device action cancelled.", true); };
  const contextChanged = (context: ReturnType<App["getHostContext"]>) => { if (active()) { applyTheme(context); if (context && Object.hasOwn(context, OPENAI_MODEL_CONTEXT_KEY)) syncAttachment(); } };
  app.addEventListener("toolresult", toolresult);
  app.addEventListener("toolcancelled", cancelled);
  app.addEventListener("hostcontextchanged", contextChanged);
  // The host still needs the teardown acknowledgement over this transport.
  app.onteardown = async () => { if (active()) dispose(true); return {}; };
  app.onerror = error => { if (active()) showNotice(errorMessage(error), true); };
  const dispose = (fromHost = false) => {
    if (!active()) return;
    ended = true;
    attachment++;
    lifecycle++;
    frameGeneration++;
    connection?.abort();
    connection = undefined;
    stopPolling();
    stopVideo(true);
    keyboard?.dispose();
    keyboard = undefined;
    videoMetrics = undefined;
    Reflect.deleteProperty(window, "__SIM_STAGE_VIDEO_DIAGNOSTICS__");
    observer?.disconnect();
    observer = undefined;
    removers.splice(0).forEach(remove => remove());
    currentApp.removeEventListener("toolresult", toolresult);
    currentApp.removeEventListener("toolcancelled", cancelled);
    currentApp.removeEventListener("hostcontextchanged", contextChanged);
    currentApp.onteardown = undefined;
    currentApp.onerror = undefined;
    if (!preview && !fromHost) void currentApp.close().catch(() => {});
    session = capture = screenImage = undefined;
    observedSettings = {};
    busy = initialized = false;
    updateControls();
  };
  disposeAttachment = dispose;
  const ready = (async () => {
    try {
      if (preview) {
        applyDocumentTheme(matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
        publish({ attachmentStatus: "Screen attachment is available inside ChatGPT." });
        initialized = true;
        await run(async () => { receiveResult(await callTool("sim_stage_status", {})); });
      } else {
        await currentApp.connect();
        if (!active()) { void currentApp.close().catch(() => {}); return; }
        removers.push(currentApp.setupSizeChangedNotifications());
        initialized = true;
        applyTheme(app.getHostContext());
        contextEnabled = Boolean(app.getHostCapabilities()?.updateModelContext?.image);
        if (!contextEnabled) publish({ attachmentStatus: "This host does not support screen attachments." });
        syncAttachment();
      }
      if (!active()) return;
      updateControls();
      if (session && !capture) await refreshCapture();
      else schedulePoll();
    } catch (error) {
      if (active()) { showNotice(errorMessage(error), true); updateControls(); }
    }
  })();
  return { ready, dispose };
}
