import { useMemo, useState } from "react";
import { Check, ChevronRight, Glasses, LoaderCircle, MonitorSmartphone, Plus, RefreshCw, Smartphone, Tablet, Trash2, TriangleAlert, Tv, Watch } from "lucide-react";
import { AlertDialog } from "radix-ui";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import type { Device } from "../shared.js";
import { cancelConnection, canDeleteSimulator, connectDevice, createDevice, deleteSimulator, dismissNotice, getSnapshot, scanDevices, type ViewerState } from "../viewer-controller.js";

// User-editable names do not identify hardware.
export function deviceForm(device?: Device) {
  return device?.family ?? "unknown";
}

const icons = { phone: Smartphone, tablet: Tablet, watch: Watch, tv: Tv, vision: Glasses, unknown: MonitorSmartphone };
export function DeviceIcon({ device }: { device: Device }) {
  const Icon = icons[deviceForm(device)];
  return <Icon aria-hidden="true" />;
}

const running = (device: Device) => device.state.toLowerCase() === (device.kind === "simulator" ? "booted" : "connected");
const families = Object.keys(icons);
function compareSimulators(left: Device, right: Device) {
  return Number(right.available) - Number(left.available)
    || families.indexOf(deviceForm(left)) - families.indexOf(deviceForm(right))
    || right.runtime.localeCompare(left.runtime, undefined, { numeric: true })
    || left.name.localeCompare(right.name);
}

function creator(device: Device) {
  if (device.ownedByInstance) return "Created here";
  if (device.creationOwner) return `Created by ${device.creationOwner.label}`;
  if (device.createdByHub) return "Created by Sim Stage";
}

const identity = (device: Device) => JSON.stringify([device.name, device.runtime, device.kind, creator(device)]);
type Removal = { device: Device; trigger: HTMLButtonElement };

function DeviceRow({ device, state, sameName, duplicate, onDelete }: {
  device: Device; state: ViewerState; sameName: boolean; duplicate: boolean; onDelete: (target: Removal) => void;
}) {
  const current = device.id === state.session?.device.id;
  const connecting = state.connecting && state.selectedDeviceId === device.id;
  const held = state.hub.elsewhere?.find(item => item.deviceId === device.id);
  const owner = creator(device);
  const status = held ? `In use${held.owners?.length ? " by " + held.owners.map(owner => owner.label).join(", ") : " in another chat"}`
    : !device.available ? "Unavailable" : current ? "Connected" : running(device) ? "Running" : device.kind === "simulator" ? "Shut down" : "Not connected";
  return <li className="device-item">
    <button type="button" className="device-row" aria-current={current} disabled={current || !device.available || state.busy || !state.initialized || state.ended} aria-busy={connecting} onClick={() => void connectDevice(device.id)}>
      <DeviceIcon device={device} />
      <span className="device-row-copy">
        <span className="device-row-name" dir="auto" title={sameName ? `${device.name} · ${device.id}` : device.name}>{device.name}</span>
        <span className="device-row-meta">{device.runtime || device.platform} · {status}{owner && ` · ${owner}`}{duplicate && ` · ${device.id.slice(-8)}`}</span>
      </span>
      {connecting ? <LoaderCircle className="animate-spin" /> : current ? <Check /> : <ChevronRight />}
    </button>
    {canDeleteSimulator(state, device) && <Button className="remove-simulator" variant="ghost" size="icon-sm"
      aria-label={`Delete ${device.name}, ${device.runtime || device.platform}${duplicate ? ", " + device.id : ""}`} title="Delete simulator"
      disabled={state.busy || !state.initialized || state.ended} onClick={event => onDelete({ device, trigger: event.currentTarget })}><Trash2 /></Button>}
  </li>;
}

function ConfirmDeletion({ target, duplicate, state, close }: {
  target: Removal; duplicate: boolean; state: ViewerState; close: () => void;
}) {
  const { device, trigger } = target;
  const [pending, setPending] = useState(false);
  // Discovery refreshes the chooser while disconnected. Keep any failure
  // visible until acknowledged instead of offering to repeat an uncertain delete.
  const [failure, setFailure] = useState("");
  async function remove() {
    setPending(true);
    if (await deleteSimulator(device)) return close();
    setFailure(getSnapshot().notice);
    setPending(false);
  }
  return <AlertDialog.Root open onOpenChange={open => {
    if (open || pending) return;
    if (failure && state.notice === failure) dismissNotice();
    close();
  }}>
    <AlertDialog.Portal>
      <AlertDialog.Overlay className="delete-backdrop" />
      <AlertDialog.Content className="delete-dialog" onCloseAutoFocus={event => {
        event.preventDefault();
        (trigger.isConnected ? trigger : document.getElementById("scan"))?.focus();
      }}>
        <AlertDialog.Title>{failure ? "Deletion not confirmed" : "Delete simulator?"}</AlertDialog.Title>
        <AlertDialog.Description>
          <bdi>{device.name}</bdi> · {device.runtime || device.platform}{duplicate && <code>{device.id}</code>}
        </AlertDialog.Description>
        {failure ? <p role="alert">{failure}</p> : <p>All its apps and data will be permanently erased.</p>}
        <div className="device-actions">
          <AlertDialog.Cancel asChild><Button size="sm" variant="ghost" disabled={pending}>{failure ? "Close" : "Cancel"}</Button></AlertDialog.Cancel>
          {!failure && <Button size="sm" variant="destructive" aria-label="Delete simulator" disabled={pending || state.busy || state.ended}
            onClick={() => void remove()}>{pending ? "Deleting…" : "Delete"}</Button>}
        </div>
      </AlertDialog.Content>
    </AlertDialog.Portal>
  </AlertDialog.Root>;
}

function CreateSimulator({ state, cancel }: { state: ViewerState; cancel: () => void }) {
  const types = state.hub.simulatorTypes ?? [];
  const [deviceType, setDeviceType] = useState(types.find(item => item.name.startsWith("iPhone"))?.name ?? types[0]?.name ?? "");
  const [runtime, setRuntime] = useState("");
  const [name, setName] = useState("");
  const runtimes = types.find(item => item.name === deviceType)?.runtimes ?? [];
  return <form className="new-simulator" onSubmit={event => {
    event.preventDefault();
    if (state.busy || !deviceType.trim()) return;
    void createDevice({ deviceType: deviceType.trim(), name: name.trim() || undefined, runtime: runtime || undefined }).then(ok => {
      // If boot failed after creation, offer the new device instead of making a second one.
      if (!ok && getSnapshot().selectedDeviceId) cancel();
    });
  }}>
    <h2>New simulator</h2>
    <label>Model
      {types.length ? <select value={deviceType} onChange={event => { setDeviceType(event.target.value); setRuntime(""); }}>
        {types.map(type => <option key={type.name}>{type.name}</option>)}
      </select> : <Input required maxLength={200} placeholder="iPhone 17 Pro" value={deviceType} onChange={event => setDeviceType(event.target.value)} />}
    </label>
    {runtimes.length > 0 && <label>System
      <select value={runtime} onChange={event => setRuntime(event.target.value)}>
        <option value="">Latest compatible</option>
        {runtimes.map(version => <option key={version}>{version}</option>)}
      </select>
    </label>}
    <label>Name <Input placeholder="Optional" autoComplete="off" maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
    <div className="device-actions">
      <Button type="button" variant="ghost" size="sm" onClick={cancel}>Cancel</Button>
      <Button type="submit" size="sm" disabled={state.busy || !deviceType.trim()}>Create and start</Button>
    </div>
  </form>;
}

/** The first-run picker and the connected device menu use the same inventory and ownership checks. */
export function DeviceChooser({ state }: { state: ViewerState }) {
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<Removal>();
  const session = state.session;
  const busyDevice = state.busyDevice;
  const busyName = busyDevice && state.hub.devices.find(item => item.id === busyDevice.deviceId)?.name;
  const { active, simulators, physical, names, identities } = useMemo(() => {
    const devices = [...state.hub.devices];
    if (session && !devices.some(item => item.id === session.device.id)) devices.push(session.device);
    devices.sort(compareSimulators);
    const active: Device[] = [], simulators: Device[] = [], physical: Device[] = [];
    const names = new Map<string, number>(), identities = new Map<string, number>();
    for (const device of devices) {
      const label = identity(device);
      names.set(device.name, (names.get(device.name) ?? 0) + 1);
      identities.set(label, (identities.get(label) ?? 0) + 1);
      if (device.id === session?.device.id || running(device) && device.available) active.push(device);
      else if (device.kind === "simulator") simulators.push(device);
      else physical.push(device);
    }
    return { active, simulators, physical, names, identities };
  }, [state.hub.devices, session?.device.id]);
  const loading = !state.initialized || (state.busy && !state.hub.devices.length);
  const list = (devices: Device[]) => <ul className="device-list">{devices.map(device =>
    <DeviceRow key={device.id} state={state} device={device} sameName={names.get(device.name)! > 1} duplicate={identities.get(identity(device))! > 1} onDelete={setRemoving} />)}</ul>;

  return <div className="chooser" aria-busy={loading}>
    {removing && <ConfirmDeletion target={removing} duplicate={(names.get(removing.device.name) ?? 0) > 1} state={state} close={() => setRemoving(undefined)} />}
    {state.connecting && <div className="connecting">
      <LoaderCircle className="animate-spin" />
      <p role="status">{state.notice}</p>
      <Button variant="outline" size="sm" onClick={cancelConnection}>Cancel</Button>
    </div>}
    {busyDevice && <Alert><TriangleAlert /><AlertTitle>{busyName ?? "Device"} in use</AlertTitle><AlertDescription><p>Both chats can send input if you share control.</p><Button size="sm" disabled={state.busy} onClick={() => void connectDevice(busyDevice.deviceId, true)}>Share control</Button></AlertDescription></Alert>}
    {state.noticeError && !state.busyDevice && !removing && state.selectedDeviceId !== session?.device.id && <Alert variant="destructive"><TriangleAlert /><AlertTitle>Could not connect</AlertTitle><AlertDescription>{state.notice}</AlertDescription></Alert>}
    {!state.connecting && state.hub.warnings.length > 0 && <Alert><TriangleAlert /><AlertTitle>Some devices could not be listed</AlertTitle><AlertDescription>{state.hub.warnings.map(warning => <p key={warning}>{warning}</p>)}</AlertDescription></Alert>}
    {creating ? <div hidden={state.connecting}><CreateSimulator state={state} cancel={() => setCreating(false)} /></div> : !state.connecting && <>
      <div className="device-actions">
        <Button id="new-device" variant="ghost" size="sm" disabled={loading || state.busy || state.ended} onClick={() => setCreating(true)}><Plus />New simulator</Button>
        <Button id="scan" variant="ghost" size="icon-sm" disabled={loading || state.busy || state.ended} onClick={() => void scanDevices()} aria-label="Refresh device list"><RefreshCw className={state.busy ? "animate-spin" : undefined} /></Button>
      </div>
      {loading ? <ul className="device-list" aria-label="Loading devices">{[0, 1, 2].map(index => <li key={index} className="device-row-skeleton" />)}</ul> : <>
        {active.length > 0 && <section className="device-group"><h2>Running</h2>{list(active)}</section>}
        {simulators.length > 0 && <section className="device-group">
          <h2>{active.length ? "Other simulators" : "Simulators"}</h2>
          {list(simulators)}
        </section>}
        {physical.length > 0 && <section className="device-group"><h2>Physical devices</h2>{list(physical)}</section>}
        {!state.hub.devices.length && !session && <p className="chooser-empty">No devices found. Install a simulator runtime in Xcode or connect a paired device, then refresh.</p>}
      </>}
    </>}
  </div>;
}
