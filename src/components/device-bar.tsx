import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, LoaderCircle, Pause, Play, Unplug } from "lucide-react";
import { Popover } from "radix-ui";
import { Button } from "./ui/button.js";
import { DeviceChooser } from "./device-picker.js";
import { cancelConnection, scanDevices, setLive, toggleConnection, type ViewerState } from "../viewer-controller.js";

export function DeviceBar({ state, controls }: { state: ViewerState; controls?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const device = state.session?.device;
  const workspace = state.hub.instance?.workspacePath && state.hub.instance.label;
  useEffect(() => setOpen(false), [state.session?.id]);

  if (!device) return <header className="device-bar">
    <h1 className="device-bar-title">Choose a device</h1>
    {workspace && <span className="device-meta" title={state.hub.instance?.workspacePath}>{workspace}</span>}
  </header>;

  const runtime = device.runtime || device.platform;
  const pending = state.busy || state.liveEnabled && !state.inputReady && !state.videoError;
  const pauseLabel = state.liveEnabled ? "Pause live screen" : "Resume live screen";
  const status = !state.liveEnabled ? "Paused" : state.busy ? state.notice : state.videoError ? "Screenshots" :
    state.inputError ? "Slower input" : state.videoReady ? "Live" : state.capture ? "Connected" : "Connecting…";
  const detail = [status, state.videoReady && state.videoCodec, state.videoReady && state.videoFps ? `${state.videoFps} fps` : null].filter(Boolean).join(" · ");
  return <header className="device-bar">
    <Popover.Root open={open} onOpenChange={next => {
      setOpen(next);
      if (next && !state.hub.devices.length && !state.busy) void scanDevices();
    }} modal>
      <Popover.Trigger asChild>
        <button id="device-switcher" className="device-identity" aria-label={`Switch device, ${device.name}, ${runtime}`} title={`${device.name} · ${runtime}${workspace ? " · " + workspace : ""}`}>
          <span className="device-name" dir="auto">{device.name}</span>
          <ChevronDown aria-hidden="true" />
          <span className="device-meta">{runtime}{workspace && ` · ${workspace}`}</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="viewer-popover device-menu" align="start" sideOffset={6} collisionPadding={8} aria-label="Devices">
          <DeviceChooser state={state} />
          {!state.connecting && <button id="connection" className="menu-action" disabled={state.busy || state.ended} onClick={() => void toggleConnection()}><Unplug />Disconnect</button>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
    <span id="video-status" role="status" title={detail} className="device-status" data-paused={!state.liveEnabled}>
      {pending ? <LoaderCircle className="animate-spin" aria-hidden="true" /> :
        <span className="status-dot" data-state={!state.liveEnabled ? "off" : state.videoError || state.inputError ? "error" : "live"} />}
      <span className={state.liveEnabled ? "sr-only" : undefined}>{status}</span>
    </span>
    {state.connecting && !open ? <Button size="sm" variant="ghost" onClick={cancelConnection}>Cancel</Button> :
      <Button id="live" variant="ghost" size="icon" className="control-button device-pause" aria-label={pauseLabel} title={pauseLabel} disabled={!state.initialized || state.ended} onClick={() => setLive(!state.liveEnabled)}>{state.liveEnabled ? <Pause /> : <Play />}</Button>}
    {controls}
  </header>;
}
