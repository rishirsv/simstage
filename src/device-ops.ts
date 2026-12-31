import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import type { Session } from "./shared.js";
import { controlLabels, deviceOperationSchema, importDestination, type Control, type DeviceOperation, type DeviceOperationResult } from "./device-ops-shared.js";

type Command = (args: string[], timeout?: number) => Promise<string>;
const exec = promisify(execFile);
const helper = fileURLToPath(new URL(import.meta.url.endsWith("/src/device-ops.ts") ? "../packages/sim-stage-mcp/dist/simulator-stream" : "./simulator-stream", import.meta.url));
const nativeResult = z.object({
  apps: z.array(z.object({ id: z.string(), name: z.string(), user: z.boolean() })).optional(),
  displays: z.array(z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive(), pixelsPerPoint: z.number().positive() })).optional(),
  path: z.string().optional(), executable: z.string().optional(), cancelled: z.boolean().optional(), ok: z.boolean().optional(), error: z.string().optional(),
});
async function native(id: string, action: "apps" | "displays" | "choose" | "show-keyboard" | "hide-keyboard") {
  let result: z.infer<typeof nativeResult>;
  try {
    const { stdout } = await exec(helper, ["--device-ops", action, id], { timeout: action === "choose" ? 45_000 : 5000 });
    result = nativeResult.parse(JSON.parse(stdout));
  } catch {
    throw new Error(action === "choose" ? "The app chooser closed or timed out." : "This simulator control is unavailable on this Mac.");
  }
  if (result.error) throw new Error(result.error);
  return result;
}

const names = {
  keyboard: "GSEventHardwareKeyboardAttached",
  slow: "com.apple.UIKit.SimulatorSlowMotionAnimationState",
  mute: "com.apple.springboard.volumestate",
};
type Setting = keyof typeof names;
type Values = Partial<Record<Control, string>>;
type Change = { original: string; applied: string };
type Changes = Map<Control, Change>;

// Only accept the known, empty status format as permission to override. Preserve
// the full returned state to avoid clearing changes made by anyone else.
async function statusBar(id: string, command: Command) {
  const output = await command(["simctl", "status_bar", id, "list"]);
  const header = /^Current Status Bar Overrides:\s*=+\s*/;
  if (!header.test(output)) throw new Error("The simulator could not report its status bar.");
  return output.replace(header, "").trim();
}

async function readValues(id: string, command: Command): Promise<Values> {
  const [state, bar] = await Promise.allSettled([
    command(["simctl", "spawn", id, "notifyutil", ...Object.values(names).flatMap(name => ["-g", name])]),
    statusBar(id, command),
  ]);
  const values: Values = {};
  if (bar.status === "fulfilled") values.statusBar = bar.value;
  if (state.status === "fulfilled") {
    const lines = new Map<string, string>();
    for (const line of state.value.split("\n")) {
      const [name, value, extra] = line.trim().split(/\s+/);
      if (value && !extra) lines.set(name, value);
    }
    for (const key of Object.keys(names) as Setting[]) {
      const value = lines.get(names[key]);
      if (value !== undefined && (key === "mute" ? /^(?:100|[1-9]?\d)$/.test(value) : /^[01]$/.test(value))) values[key] = value;
    }
  }
  return values;
}

function controlState(values: Values, changes: Changes): DeviceOperationResult {
  const controls: DeviceOperationResult["controls"] = {};
  for (const key of Object.keys(values) as Control[]) {
    const current = values[key];
    if (key === "statusBar") {
      const ours = !!current && changes.get(key)?.applied === current;
      controls.statusBar = { enabled: ours, ...(current && !ours ? { locked: "Another status bar override is active." } : {}) };
    } else {
      const locked = key === "mute" && current === "0" && !changes.has(key);
      controls[key] = { enabled: current === (key === "slow" ? "1" : "0"), ...(locked ? { locked: "The simulator volume was already zero." } : {}) };
    }
  }
  return { controls, changed: changes.size > 0 };
}

async function writeSetting(id: string, command: Command, key: Control, value: string, nativeCommand: typeof native) {
  const change = (args: string[]) => command(args).catch(() => {
    throw new Error(`Could not change ${controlLabels[key]}. Check the simulator.`);
  });
  if (key === "statusBar") {
    if (value === "") await change(["simctl", "status_bar", id, "clear"]);
    else {
      await change(["simctl", "status_bar", id, "override", "--time", "9:41", "--dataNetwork", "wifi", "--wifiMode", "active", "--wifiBars", "3", "--cellularMode", "active", "--cellularBars", "4", "--batteryState", "charged", "--batteryLevel", "100"]);
      const applied = await statusBar(id, command).catch(() => {
        throw new Error("The status bar changed. Check it manually because automatic restoration is unavailable.");
      });
      if (!applied) throw new Error("The simulator didn’t apply a status bar override.");
      return applied;
    }
  } else if (key === "keyboard") {
    if (!(await nativeCommand(id, value === "1" ? "hide-keyboard" : "show-keyboard")).ok) throw new Error("Could not change the on-screen keyboard.");
  } else {
    await change(["simctl", "spawn", id, "notifyutil", "-s", names[key], value, "-p", names[key]]);
  }
  return value;
}

type Transfer = { id: string; name: string; size: number; offset: number; path: string; handle: FileHandle };

async function checkTransfer(file: Transfer) {
  const [actual, expected] = await Promise.all([lstat(file.path, { bigint: true }), file.handle.stat({ bigint: true })]);
  if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.nlink !== 1n || await realpath(file.path) !== file.path)
    throw new Error("The temporary file changed. Import stopped.");
}

async function dispose(file: Transfer) {
  try {
    try {
      await checkTransfer(file);
      await unlink(file.path);
      await rmdir(dirname(file.path));
    } finally { await file.handle.close(); }
  } catch {
    throw new Error("Could not remove the temporary copy.");
  }
}

async function stage(op: Extract<DeviceOperation, { type: "import" }>): Promise<Transfer> {
  const folder = await mkdtemp(join(await realpath(tmpdir()), "sim-stage-import-"));
  const path = join(folder, op.name);
  try {
    const handle = await open(path, "wx", 0o600);
    return { id: op.transfer, name: op.name, size: op.size, offset: 0, path, handle };
  } catch {
    await rmdir(folder);
    throw new Error("Could not create a temporary copy. Check the name and free space.");
  }
}

async function saveDocument(id: string, file: Transfer, command: Command) {
  const groups = await command(["simctl", "get_app_container", id, "com.apple.DocumentsApp", "groups"]);
  const container = groups.match(/^group\.com\.apple\.FileProvider\.LocalStorage\t(.+)$/m)?.[1];
  const root = join(homedir(), "Library/Developer/CoreSimulator/Devices", id, "data/Containers/Shared/AppGroup");
  if (!container || dirname(container) !== root || !z.uuid().safeParse(basename(container)).success || await realpath(container) !== container)
    throw new Error("The simulator’s local Files folder is unavailable.");
  const storage = join(container, "File Provider Storage");
  try { await mkdir(storage); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (await realpath(storage) !== storage || !(await lstat(storage)).isDirectory()) throw new Error("The simulator’s Files location changed.");
  try { await copyFile(file.path, join(storage, file.name), constants.COPYFILE_EXCL); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("A file with that name already exists. Rename your file first.");
    throw new Error("Could not copy the document to Files.");
  }
}

export function iOSSimulatorId(session: Session) {
  const { id, kind, platform } = session.device;
  if (kind !== "simulator" || !z.uuid().safeParse(id).success || platform !== "iOS") throw new Error("Choose an iOS simulator.");
  return id;
}

/** Called inside AppleHub's session queue. Transfers and reversible changes never follow the viewer to another session. */
export class DeviceOperations {
  constructor(private readonly nativeCommand = native) {}

  private changes = new Map<string, Changes>();
  private transfers = new Map<string, Transfer>();

  private async receive(session: Session, op: Extract<DeviceOperation, { type: "import" }>, command: Command) {
    const destination = importDestination(op.name);
    if (destination === "Install app" || destination === "Device build") throw new Error("Use Install app and select an iOS simulator .app build.");
    const data = Buffer.from(op.data, "base64");
    if (op.offset + data.length > op.size || (!data.length && op.size)) throw new Error("The import size does not match the file.");
    let file = this.transfers.get(session.id);
    if (!file) {
      if (op.offset !== 0) throw new Error("This file transfer is no longer active.");
      file = await stage(op);
    }
    if (file.id !== op.transfer) throw new Error("Another file is being imported to this simulator.");
    let message: string;
    try {
      if (file.name !== op.name || file.size !== op.size || file.offset !== op.offset) throw new Error("The import changed or arrived out of order.");
      await file.handle.writeFile(data);
      file.offset += data.length;
      if (file.offset < file.size) {
        this.transfers.set(session.id, file);
        return { received: file.offset };
      }
      await checkTransfer(file);
      if (destination === "Photos") {
        try { await command(["simctl", "addmedia", session.device.id, file.path]); }
        catch { throw new Error("Photos could not import this image or video."); }
      } else await saveDocument(session.device.id, file, command);
      message = `Added ${file.name} to ${destination}.`;
    } catch (error) {
      this.transfers.delete(session.id);
      const detail = error instanceof Error && !("code" in error) ? error.message : "Could not save the file. Check available storage.";
      try { await dispose(file); }
      catch { throw new Error(`${detail} Could not remove the temporary copy.`); }
      throw new Error(detail);
    }
    this.transfers.delete(session.id);
    try { await dispose(file); }
    catch { return { received: file.offset, message, warning: `${message} Could not remove the temporary copy.` }; }
    return { received: file.offset, message };
  }

  async run(session: Session, operation: DeviceOperation, command: Command, check?: () => void): Promise<DeviceOperationResult> {
    const id = iOSSimulatorId(session);
    const op = deviceOperationSchema.parse(operation);
    switch (op.type) {
      case "displays": {
        const { displays } = await this.nativeCommand(id, "displays");
        if (!displays?.length) throw new Error("Could not determine the physical display size.");
        return { displays };
      }
      case "apps": {
        const { apps } = await this.nativeCommand(id, "apps");
        if (!apps) throw new Error("Could not list installed apps.");
        return { apps: apps.sort((a, b) => Number(b.user) - Number(a.user) || a.name.localeCompare(b.name)) };
      }
      case "openURL":
        try { await command(["simctl", "openurl", id, op.url]); }
        catch (cause) { throw new Error("Couldn’t confirm the link opened. Check the simulator before trying again.", { cause }); }
        return {};
      case "install": {
        const { path, executable, cancelled } = await this.nativeCommand(id, "choose");
        if (cancelled) return {};
        if (!path || !executable || dirname(executable) !== path) throw new Error("No app selected.");
        check?.();
        const build = await command(["vtool", "-show-build", executable]).catch(() => {
          throw new Error("Could not verify the app. Choose a compatible iOS simulator build.");
        });
        if (!/^\s*platform\s+IOSSIMULATOR\s*$/m.test(build)) throw new Error("Choose a compatible iOS simulator build.");
        check?.();
        try { await command(["simctl", "install", id, path]); }
        catch { throw new Error("Could not confirm installation. Check the simulator and selected build before trying again."); }
        return { message: `Installed ${basename(path)}.` };
      }
      case "import": return this.receive(session, op, command);
      case "cancel": {
        const file = this.transfers.get(session.id);
        if (file?.id === op.transfer) { this.transfers.delete(session.id); await dispose(file); }
        return {};
      }
    }
    const changes = this.changes.get(session.id) ?? new Map<Control, Change>();
    const values = await readValues(id, command);
    if (op.type === "controls") {
      if (!Object.keys(values).length) throw new Error("The simulator couldn’t report its settings.");
      for (const [key, change] of changes) {
        if (values[key] !== undefined && values[key] !== change.applied) changes.delete(key);
      }
    } else if (op.type === "set") {
      check?.();
      const { control: key, enabled } = op;
      const previous = values[key];
      if (previous === undefined) throw new Error("The simulator did not report this setting.");
      const change = changes.get(key);
      const state = controlState(values, changes).controls![key]!;
      if (change && previous !== change.applied) {
        changes.delete(key);
        // Xcode can restore the on-screen keyboard while entering text.
        if (key !== "keyboard" || state.enabled !== enabled)
          throw new Error("This setting changed outside Sim Stage. Refresh to see its current value.");
      }
      if (state.locked) throw new Error(state.locked);
      if (state.enabled !== enabled) {
        const desired = change?.original ?? (key === "statusBar" ? "override" : key === "mute" ? "0" : previous === "0" ? "1" : "0");
        const applied = await writeSetting(id, command, key, desired, this.nativeCommand);
        if (change) changes.delete(key);
        else changes.set(key, { original: previous, applied });
        values[key] = applied;
      }
    } else if (op.type === "restore") {
      const failures: string[] = [];
      for (const [key, change] of changes) {
        if (values[key] === undefined) { failures.push(controlLabels[key]); continue; }
        if (values[key] === change.applied) {
          check?.();
          try { values[key] = await writeSetting(id, command, key, change.original, this.nativeCommand); }
          catch { failures.push(controlLabels[key]); continue; }
        }
        changes.delete(key);
      }
      if (failures.length) throw new Error(`Could not restore ${failures.join(", ")}.`);
    }
    if (changes.size) this.changes.set(session.id, changes);
    else this.changes.delete(session.id);
    return controlState(values, changes);
  }

  async restore(session: Session, command: Command) {
    const file = this.transfers.get(session.id);
    const pending: Promise<unknown>[] = [];
    if (this.changes.get(session.id)?.size) pending.push(this.run(session, { type: "restore" }, command));
    if (file) pending.push(dispose(file));
    const results = await Promise.allSettled(pending);
    this.changes.delete(session.id);
    this.transfers.delete(session.id);
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason.message] : []);
    if (failures.length) throw new Error(failures.join(" "));
  }
}
