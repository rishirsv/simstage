import { useRef } from "react";
import { Camera, Clipboard, Ellipsis, Hand, House, ImagePlus, Keyboard, ListTree, LockKeyhole, MonitorCog, Route, RotateCcw, RotateCw, ScanEye, SlidersHorizontal, Smartphone, Square, Video, Volume1, Volume2 } from "lucide-react";
import { Popover } from "radix-ui";
import { Button } from "./ui/button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.js";
import { ZoomControl, type Viewport } from "./viewport.js";
import { saveScreenshot, showSteps, startRecording, stopRecording, useRecording, useStepsActive } from "./capture-tools.js";
import { keyboardCommands, runKeyboardCommand } from "../keyboard.js";
import { attachScreen, performAction, type ViewerState } from "../viewer-controller.js";
import { coordinateSpaceMatchesFrame } from "../video-player.js";
import type { Panel } from "./screen-viewer.js";

function Control({ id, label, pressed, disabled, onClick, children, className = "" }: {
  id: string; label: string; pressed?: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode; className?: string;
}) {
  return <Tooltip><TooltipTrigger asChild>
    <Button id={id} variant="ghost" size="icon" className={`control-button ${className}`} aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>{children}</Button>
  </TooltipTrigger><TooltipContent sideOffset={5}>{label}</TooltipContent></Tooltip>;
}

const orientations = ["portrait", "landscapeLeft", "portraitUpsideDown", "landscapeRight"] as const;

function rotation({ capture, videoDimensions }: ViewerState) {
  // A tap can supersede the Xcode reply to the last rotation. Keep the
  // reported device angle for orientation-locked apps only on matching frames.
  const bounds = videoDimensions ?? capture?.coordinateSpace;
  const current = capture && (!videoDimensions || coordinateSpaceMatchesFrame(capture.coordinateSpace, videoDimensions))
    ? capture.deviceOrientation?.replaceAll(" ", "").toLowerCase() : undefined;
  const reported = orientations.findIndex(orientation => orientation.toLowerCase() === current);
  const landscape = bounds && bounds.width > bounds.height;
  const index = reported >= 0 ? reported : landscape ? 1 : 0;
  return { index, reported, bounds, landscape };
}

function Hardware({ state, disabled }: { state: ViewerState; disabled: boolean }) {
  const { index, reported, bounds, landscape } = rotation(state);
  const orientation = ["Portrait", "Landscape left", "Upside down", "Landscape right"][index];
  const screen = landscape ? "landscape" : "portrait";
  return <details>
    <summary><Smartphone />Device controls</summary>
    <div className="menu-commands">
      {bounds && <p>{reported < 0 ? `Screen in ${screen}` : landscape === (reported % 2 === 1) ? orientation : `${orientation} · Screen in ${screen}`}</p>}
      <button id="rotate-left" disabled={disabled} onClick={() => void performAction({ type: "orientation", orientation: orientations[(index + 1) % 4] })}><RotateCcw />Rotate left</button>
      <button id="rotate-right" disabled={disabled} onClick={() => void performAction({ type: "orientation", orientation: orientations[(index + 3) % 4] })}><RotateCw />Rotate right</button>
      <button id="volume-up" disabled={disabled} onClick={() => void performAction({ type: "button", button: "volumeUp" })}><Volume2 />Volume up</button>
      <button id="volume-down" disabled={disabled} onClick={() => void performAction({ type: "button", button: "volumeDown" })}><Volume1 />Volume down</button>
      <Popover.Close id="lock" disabled={disabled} onClick={() => void performAction({ type: "button", button: "lock" })}><LockKeyhole />Lock</Popover.Close>
    </div>
  </details>;
}

export function DeviceControls({ state, viewport, typing, agentView, panel, onTyping, onAgentView, onPanel }: {
  state: ViewerState; viewport: Viewport; typing: boolean; agentView: boolean; panel?: Panel;
  onTyping: (value: boolean) => void; onAgentView: (value: boolean) => void; onPanel: (panel?: Panel) => void;
}) {
  const focusTyping = useRef(false);
  const recording = useRecording();
  const steps = useStepsActive();
  const simulator = state.session?.device.kind === "simulator";
  const disabled = !state.inputReady || state.busy;
  const noCapture = disabled || !state.capture;
  const elements = () => onPanel(panel === "elements" ? undefined : "elements");
  const agentLabel = agentView ? "Hide what the agent sees" : "Show what the agent sees";
  return <nav className="controls" aria-label="Device controls">
    {recording !== undefined && <Button variant="ghost" id="stop-recording" className="recording" size="sm" aria-label="Stop recording" title="Stop recording" onClick={stopRecording}><Square fill="currentColor" />{Math.floor(recording / 60)}:{String(recording % 60).padStart(2, "0")}</Button>}
    {steps && <Control id="review-steps" label="Review steps" pressed onClick={showSteps}><Route /></Control>}
    <Control id="home" label="Home" disabled={!state.inputReady || state.busy && !state.liveInput} onClick={() => void performAction({ type: "button", button: "home" })}><House /></Control>
    <Control id="rotate" label="Rotate" disabled={disabled} onClick={() => void performAction({ type: "orientation", orientation: rotation(state).index % 2 ? "portrait" : "landscapeLeft" })}><RotateCw /></Control>
    <Control id="quick-screenshot" label="Save screenshot" disabled={noCapture} onClick={() => void saveScreenshot()}><Camera /></Control>
    <Control id="show-elements" label="Elements" className="inspect-control" pressed={panel === "elements"} onClick={elements}><ListTree /></Control>
    <ZoomControl viewport={viewport} />
    <Popover.Root modal>
      <Popover.Trigger asChild>
        <Button id="more" variant="ghost" size="icon" className="control-button" aria-label="More controls" title="More controls"><Ellipsis /></Button>
      </Popover.Trigger>
      <Popover.Portal><Popover.Content className="viewer-popover more-menu" align="end" sideOffset={6} collisionPadding={8} aria-label="More controls" onCloseAutoFocus={event => {
        if (!focusTyping.current) return;
        focusTyping.current = false;
        event.preventDefault();
        document.getElementById("type-text")?.focus();
      }}>
        <Popover.Close id="screenshot" disabled={noCapture} onClick={() => void saveScreenshot()}><Camera />Save screenshot</Popover.Close>
        {simulator && (recording === undefined ?
          <Popover.Close id="record" disabled={!state.videoReady || !state.liveEnabled} onClick={() => void startRecording()}><Video />Record video</Popover.Close> :
          <Popover.Close onClick={stopRecording}><Square />Stop recording</Popover.Close>)}
        {state.contextEnabled && <Popover.Close id="attach" disabled={noCapture} onClick={() => void attachScreen()}><ImagePlus />{state.attached ? state.attachmentStatus : "Attach screen to chat"}</Popover.Close>}
        {simulator && <Popover.Close id="steps" onClick={showSteps}><Route />{steps ? "Review steps" : "Steps"}</Popover.Close>}
        <hr />
        <Popover.Close id="open-elements" className="compact-only" onClick={elements}><ListTree />Elements</Popover.Close>
        <Popover.Close id="agent-view" aria-pressed={agentView} disabled={!agentView && (!state.liveEnabled || state.ended)} onClick={() => onAgentView(!agentView)}><ScanEye />{agentLabel}</Popover.Close>
        <Popover.Close id="show-appearance" aria-label="Appearance and accessibility settings" onClick={() => onPanel("appearance")}><SlidersHorizontal />Appearance</Popover.Close>
        {simulator && <Popover.Close id="show-tools" title="Apps, files, keyboard, sound, animations and status bar" onClick={() => onPanel("tools")}><MonitorCog />Simulator tools</Popover.Close>}
        <hr />
        <Popover.Close id="keyboard" aria-pressed={typing} onClick={() => { focusTyping.current = !typing; onTyping(!typing); }}><Keyboard />Type text</Popover.Close>
        {simulator && <details>
          <summary><Clipboard />Edit</summary>
          <div className="menu-commands">{keyboardCommands.map(item =>
            <Popover.Close key={item.id} disabled={disabled} onClick={() => runKeyboardCommand(item.id)}>{item.label}{item.shortcut && <kbd>{item.shortcut}</kbd>}</Popover.Close>)}
          </div>
        </details>}
        <Hardware state={state} disabled={disabled} />
        {simulator && <details>
          <summary><Hand />Gestures</summary>
          <div className="menu-commands"><p>Shift-click to double tap. Pinch or rotate with ⌥ drag. Pan with two fingers using ⇧⌥ drag. Drag with the middle button to move a zoomed view.</p></div>
        </details>}
      </Popover.Content></Popover.Portal>
    </Popover.Root>
  </nav>;
}
