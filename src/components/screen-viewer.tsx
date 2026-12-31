import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { keyboardTextLimit } from "../keyboard-schema.js";
import { LoaderCircle, Send, X } from "lucide-react";
import { Button } from "./ui/button.js";
import { DeviceChooser, deviceForm } from "./device-picker.js";
import { dismissNotice, initializeViewer, performAction, retryInput, retryVideo, type ViewerState } from "../viewer-controller.js";
import { elementAtPoint, screenElementRect, screenToDevicePoint } from "../screen-mapping.js";
import type { ScreenElement } from "../elements.js";
import type { DeviceActivity } from "../shared.js";
import type { Viewport } from "./viewport.js";

export type Panel = "elements" | "appearance" | "tools";
type Size = { width: number; height: number };
const percent = (value: number, total: number) => `${value / total * 100}%`;

function ActivityMark({ activity, bounds }: { activity: DeviceActivity; bounds: Size }) {
  if (!activity.point) return null;
  if (activity.to) {
    return <svg className="activity-swipe" viewBox={`0 0 ${bounds.width} ${bounds.height}`} preserveAspectRatio="none" aria-hidden="true">
      <line x1={activity.point.x} y1={activity.point.y} x2={activity.to.x} y2={activity.to.y} />
      <circle cx={activity.to.x} cy={activity.to.y} r={bounds.width / 40} />
    </svg>;
  }
  return <span className="activity-tap" style={{ left: percent(activity.point.x, bounds.width), top: percent(activity.point.y, bounds.height) }} aria-hidden="true" />;
}

// Keep small labels legible at the actual displayed size. The full list remains
// available in Elements, including labels that cannot fit in their own boxes.
const AgentView = memo(function AgentView({ elements, bounds, frame }: {
  elements: ScreenElement[]; bounds: Size; frame: RefObject<HTMLDivElement | null>;
}) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(frame.current!);
    return () => observer.disconnect();
  }, [frame]);
  const boxes = useMemo(() => {
    const labels: { x: number; y: number; width: number }[] = [];
    const priority = (item: ScreenElement) => item.focused ? 0 : item.disabled || /^(StaticText|Image|Other|NavigationBar)$/.test(item.role) ? 2 : 1;
    return [...elements].sort((a, b) => priority(a) - priority(b)).map(element => {
      const box = screenElementRect(element.frame, bounds);
      if (!box) return;
      const x = box.x * size.width / 100, y = box.y * size.height / 100;
      const width = 6 + element.ref.length * 7;
      // Keep the center of each key and control unobscured.
      const fits = box.width * size.width / 100 >= 2 * width && box.height * size.height / 100 >= 32
        && !labels.some(label => Math.abs(y - label.y) < 17 && x < label.x + label.width + 2 && label.x < x + width + 2);
      if (fits) labels.push({ x, y, width });
      return <span key={element.ref} className="agent-box" style={{ left: `${box.x}%`, top: `${box.y}%`, width: `${box.width}%`, height: `${box.height}%` }}>
        {fits && <span className="agent-ref" style={{ width }}>{element.ref}</span>}
      </span>;
    });
  }, [elements, bounds.width, bounds.height, size]);
  return <div className="agent-view" aria-hidden="true">{boxes}</div>;
});

function TypeBar({ state, onClose }: { state: ViewerState; onClose: () => void }) {
  const [text, setText] = useState("");
  const disabled = !state.inputReady || state.busy;
  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (!text || disabled) return;
    const submitted = text;
    if (await performAction({ type: "type", text: submitted })) setText(current => current === submitted ? "" : current);
  }
  return <form className="type-bar" onSubmit={event => void send(event)} onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") onClose();
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.requestSubmit(); }
  }}>
    <textarea id="type-text" autoFocus rows={2} placeholder="Type text" aria-label="Text to type on the device" value={text} autoComplete="off" maxLength={keyboardTextLimit} onChange={event => setText(event.target.value)} />
    <Button type="submit" size="sm" disabled={disabled || !text} title="Send (⌘Enter)"><Send />Send</Button>
    <Button type="button" variant="ghost" size="icon-sm" aria-label="Close keyboard" onClick={onClose}><X /></Button>
  </form>;
}

function Notices({ state, viewport }: { state: ViewerState; viewport: Viewport }) {
  const stills = state.liveEnabled && (state.videoError || state.session?.device.kind === "device");
  const progress = state.busy && !state.noticeError ? state.notice : state.refreshing ? "Refreshing screen…" : undefined;
  const video = state.videoRetrying ? "Reconnecting video…" : state.videoError ? "Video unavailable" : "Screenshots";
  return <div className="notices">
    {state.targetsMoving && <div role="status">Checking controls while the screen moves…</div>}
    {stills && <div id={state.videoError ? "video-error" : undefined}>
      <span title={state.videoMessage + " Shift-click to double tap."}>
        <span role="status">{video}{progress && ` · ${progress}`}</span>
        {state.capture && <time dateTime={state.capture.capturedAt}> · Updated {new Date(state.capture.capturedAt).toLocaleTimeString()}</time>}
      </span>
      {state.videoError && !state.videoRetrying && typeof VideoDecoder !== "undefined" && typeof EncodedVideoChunk !== "undefined" && <button id="retry-video" onClick={retryVideo}>Retry video</button>}
    </div>}
    {state.inputError && state.liveEnabled && <div id="input-error" role="status">
      <span title={state.inputError + " Shift-click to double tap."}>Using slower input</span>
      {!state.videoError && !state.videoRetrying && state.inputReady && <button id="retry-input" onClick={retryInput}>Retry input</button>}
    </div>}
    {viewport.sizeError && <div className="action-error" role="alert">
      <span>{viewport.sizeError}</span>
      <button aria-label="Dismiss size error" onClick={viewport.dismissSizeError}><X /></button>
    </div>}
    {state.noticeError && state.notice !== state.inputError && state.notice !== state.videoMessage && <div className="action-error" role="alert">
      <span>{state.notice}</span>
      <button aria-label="Dismiss error" onClick={dismissNotice}><X /></button>
    </div>}
  </div>;
}

export function ScreenViewer({ state, viewport, elements, highlight, hovered, agentView, inspecting, typing, onHover, onTyping }: {
  state: ViewerState; viewport: Viewport; elements: ScreenElement[]; highlight?: ScreenElement; hovered?: ScreenElement;
  agentView: boolean; inspecting: boolean; typing: boolean;
  onHover: (element?: ScreenElement) => void; onTyping: (value: boolean) => void;
}) {
  const { stage, frame, logical: bounds, shape, pan, style, atFit, setPan } = viewport;
  const screen = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const gesture = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const attachment = initializeViewer({ root: document.getElementById("root")!, screen: screen.current!, canvas: canvas.current!, frame: frame.current!, gesture: gesture.current! });
    return attachment.dispose;
  }, [frame]);
  const device = state.session?.device;
  const rect = highlight && bounds && state.targetsReady ? screenElementRect(highlight.frame, bounds) : undefined;
  function hover(event: ReactPointerEvent<HTMLDivElement>) {
    if (!agentView || pan || !bounds || !state.targetsReady || event.pointerType !== "mouse" || event.buttons) return;
    const point = screenToDevicePoint({ x: event.clientX, y: event.clientY }, event.currentTarget.getBoundingClientRect(), bounds);
    onHover(point && elementAtPoint(elements, point));
  }
  return <section className="viewer" aria-label="Device screen">
    {device && <Notices state={state} viewport={viewport} />}
    <div className="stage" id="viewport" ref={stage} data-mode={device ? "device" : "choose"} onKeyDown={event => { if (event.key === "Escape") setPan(false); }}>
      {!device && <DeviceChooser state={state} />}
      {device && !state.capture && !state.videoReady && <div className="screen-placeholder" role="status"><LoaderCircle className="animate-spin" /><span>{state.notice}</span></div>}
      <div id="screen-frame" className="screen-frame" ref={frame} hidden tabIndex={0} style={style}
        aria-label={pan ? "Pan view. Use the arrow keys to move. Escape to leave." : device?.kind === "simulator" && state.inputReady ? "Simulator. Type to send keys. Escape to leave." : "Device screen"}
        data-form={deviceForm(device)} data-orientation={shape && shape.width > shape.height ? "landscape" : "portrait"}
        data-inspecting={inspecting} data-busy={state.busy && !state.liveInput} data-pan={pan} data-zoomed={!atFit}
        data-input-ready={state.inputReady} data-live-input={state.liveInput} data-targets-ready={state.targetsReady}
        onPointerMove={hover} onPointerLeave={() => { if (agentView) onHover(undefined); }}>
        <img id="screen" ref={screen} alt="Connected Apple device screen" draggable={false} />
        <canvas id="screen-video" ref={canvas} aria-label="Live device screen" hidden />
        <textarea className="screen-keyboard" aria-label="Type on simulator, Escape to leave" autoComplete="off" autoCapitalize="off" spellCheck={false} tabIndex={-1} />
        {agentView && bounds && state.targetsReady && <AgentView frame={frame} elements={elements} bounds={bounds} />}
        {rect && <div className="element-highlight" data-testid="element-highlight" style={{ left: `${rect.x}%`, top: `${rect.y}%`, width: `${rect.width}%`, height: `${rect.height}%` }} aria-hidden="true" />}
        {state.activity && bounds && state.liveEnabled && <ActivityMark key={state.activity.id} activity={state.activity} bounds={bounds} />}
        <span id="gesture-mark" className="gesture-mark" ref={gesture} hidden />
      </div>
      {device && pan && <button className="moving-view" onClick={() => setPan(false)}>Done panning</button>}
      {device && agentView && !pan && hovered && rect && <p className="stage-notice" data-bottom={rect.y < 50}><span className="ref-badge">{hovered.ref}</span><span>{hovered.label || hovered.placeholder || hovered.identifier || hovered.role}</span></p>}
      {state.activity && device && state.liveEnabled && <p key={state.activity.id} className="activity-caption" role="status">{state.activity.ref && <span className="ref-badge">{state.activity.ref}</span>}{state.activity.summary}</p>}
    </div>
    {device && typing && <TypeBar key={state.session?.id} state={state} onClose={() => onTyping(false)} />}
  </section>;
}
