import { useEffect, useMemo, useRef, useState } from "react";
import { AppWindow, ArrowRight, FilePlus, RefreshCw, X } from "lucide-react";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Switch } from "./ui/switch.js";
import { controlLabels, controlNames, fileChunkBytes, importDestination, importName, testURL, type DeviceOperation, type DeviceOperationResult, type InstalledApp } from "../device-ops-shared.js";
import { connectedCall, getSnapshot, performAction, resultData, showNotice, type ViewerState } from "../viewer-controller.js";

export type ImportQueue = { sessionId: string; files: File[]; busy?: boolean };
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function importWarning(files: File[]) {
  for (const file of files) {
    if (/\.(app|ipa)$/i.test(file.name)) return "Choose an iOS simulator build with Install app.";
    const name = importName.safeParse(file.name);
    if (!name.success) return name.error.issues[0].message;
  }
}

async function utility(sessionId: string, operation: DeviceOperation) {
  const result = resultData(await connectedCall("simulator_utilities", { operation }, { sessionId }));
  if (!result) throw new Error("The simulator did not return a result.");
  return result as DeviceOperationResult;
}

async function transferFile(sessionId: string, file: File, progress: (sent: number) => void) {
  const transfer = crypto.randomUUID();
  let offset = 0;
  try {
    do {
      const bytes = new Uint8Array(await file.slice(offset, offset + fileChunkBytes).arrayBuffer());
      const data = btoa(String.fromCharCode(...bytes));
      const result = await utility(sessionId, { type: "import", transfer, name: file.name, size: file.size, offset, data });
      if (result.received !== offset + bytes.length) throw new Error("The transfer stopped. Check the file on the device.");
      offset = result.received;
      progress(offset);
      if (result.warning) return result.warning;
    } while (offset < file.size);
  } catch (error) {
    try { await utility(sessionId, { type: "cancel", transfer }); }
    catch { throw new Error(`${errorMessage(error)} Could not confirm removal of the temporary copy.`); }
    throw error;
  }
}

export function DeviceOps({ state, queue, onQueue }: {
  state: ViewerState; queue?: ImportQueue; onQueue: (queue?: ImportQueue) => void;
}) {
  const [devices, setDevices] = useState<DeviceOperationResult>();
  const [apps, setApps] = useState<InstalledApp[]>();
  const [url, setURL] = useState("");
  const [pending, setPending] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<number>();
  const picker = useRef<HTMLInputElement>(null);
  const prompt = useRef<HTMLDivElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const sessionId = state.session?.id;
  const device = state.session?.device;
  const available = device?.kind === "simulator" && device.platform === "iOS";
  const disabled = !state.inputReady || state.busy || !!pending || !!queue?.busy;
  const invalid = useMemo(() => queue && importWarning(queue.files), [queue?.files]);
  const appOptions = useMemo(() => {
    const seen = new Set<string>(), duplicates = new Set<string>();
    for (const app of apps ?? []) {
      if (seen.has(app.name)) duplicates.add(app.name);
      seen.add(app.name);
    }
    return apps?.map(app => <option key={app.id} value={app.id}>{app.name}{duplicates.has(app.name) && ` (${app.id})`}</option>);
  }, [apps]);

  function showConfirmation(message: string) {
    if (mounted.current) setNote(message);
    else if (getSnapshot().session?.id === sessionId) showNotice(message);
  }

  async function load() {
    if (!sessionId || !available) return;
    const [list, controls] = await Promise.allSettled([utility(sessionId, { type: "apps" }), utility(sessionId, { type: "controls" })]);
    if (list.status === "fulfilled") setApps(list.value.apps);
    if (controls.status === "fulfilled") setDevices(controls.value);
    const errors = [list, controls].flatMap(result => result.status === "rejected" ? [errorMessage(result.reason)] : []);
    if (errors.length) throw new Error([...new Set(errors)].join(" "));
  }
  async function run(name: string, task: () => Promise<void>) {
    setPending(name);
    setNote("");
    setError("");
    try { await task(); }
    catch (error) {
      setError(errorMessage(error));
      if (name !== "refresh" && getSnapshot().session?.id !== sessionId && device)
        showNotice(`Check ${device.name}. ${errorMessage(error)}`, true);
      else if (!mounted.current && name !== "refresh") showNotice(errorMessage(error), true);
    } finally { setPending(""); }
  }
  useEffect(() => {
    mounted.current = true;
    void run("refresh", load);
    return () => { mounted.current = false; };
  }, [sessionId, available]);
  useEffect(() => {
    if (queue && !queue.busy) setNote("");
    prompt.current?.scrollIntoView({ block: "nearest" });
  }, [queue?.files]);
  useEffect(() => { feedback.current?.scrollIntoView({ block: "nearest" }); }, [error, note]);
  if (!sessionId || !device) return null;
  if (!available) return <p className="p-4 text-sm">Choose an iOS simulator to add apps or files.</p>;

  async function send(queue: ImportQueue) {
    const { sessionId } = queue;
    let remaining = queue.files;
    const update = (busy: boolean) => {
      if (getSnapshot().session?.id === sessionId) onQueue(remaining.length ? { sessionId, files: remaining, busy } : undefined);
    };
    update(true);
    try {
      while (remaining.length) {
        const file = remaining[0];
        setProgress(0);
        const warning = await transferFile(sessionId, file, sent => setProgress(Math.floor(sent * 100 / Math.max(file.size, 1))));
        remaining = remaining.slice(1);
        update(true);
        if (warning) throw new Error(warning);
      }
      showConfirmation(queue.files.length === 1 ? `Added ${queue.files[0].name} to ${importDestination(queue.files[0].name)}.` : `Added ${queue.files.length} files.`);
    } finally { setProgress(undefined); update(false); }
  }

  return <div className="settings-pane flex min-w-0 flex-col gap-3 text-[13px] [overflow-wrap:anywhere] [&>*]:shrink-0">
    <div className="flex items-center gap-2">
      <select aria-label="Open installed app" value="" className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-background px-2"
        disabled={disabled || !apps?.length} onChange={event => void performAction({ type: "launchApp", bundleId: event.target.value })}>
        <option value="" disabled>{apps ? "Open app…" : pending ? "Reading apps…" : "Apps unavailable"}</option>
        {appOptions}
      </select>
      <Button size="icon-sm" variant="ghost" title="Refresh apps and controls" aria-label="Refresh apps and controls" disabled={!!pending || !!queue?.busy} onClick={() => void run("refresh", load)}><RefreshCw /></Button>
    </div>
    <form className="flex items-center gap-2" onSubmit={event => {
      event.preventDefault();
      if (disabled || !url.trim()) return;
      void run("url", async () => {
        const parsed = testURL.safeParse(url);
        if (!parsed.success) throw new Error(parsed.error.issues[0].message);
        await utility(sessionId, { type: "openURL", url: parsed.data });
      });
    }}>
      <Input aria-label="Web or app URL" placeholder="Web or app URL" value={url} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={event => setURL(event.target.value)} />
      <Button variant="ghost" size="icon-sm" title="Open URL" aria-label="Open URL" disabled={disabled || !url.trim()}><ArrowRight /></Button>
    </form>
    <div className="flex flex-wrap gap-2">
      <input hidden type="file" multiple ref={picker} aria-label="Choose photos or files" onChange={event => {
        const chosen = Array.from(event.target.files ?? []);
        if (chosen.length) { setError(""); setNote(""); onQueue({ sessionId, files: chosen }); }
        event.target.value = "";
      }} />
      <Button variant="outline" size="sm" disabled={!!queue?.busy} onClick={() => picker.current?.click()}><FilePlus />Add files</Button>
      <Button variant="outline" size="sm" disabled={disabled} onClick={() => void run("install", async () => {
        const result = await utility(sessionId, { type: "install" });
        if (result.message) { showConfirmation(result.message); setApps((await utility(sessionId, { type: "apps" })).apps); }
      })}><AppWindow />{pending === "install" ? "Choosing…" : "Install app…"}</Button>
    </div>
    {queue && <div className="flex flex-col gap-2 text-xs">
      <div className="max-h-32 overflow-y-auto">{queue.files.map((file, index) => <div key={index} className="flex gap-2 py-1"><span className="min-w-0 flex-1">{file.name}</span><span className="text-muted-foreground">{importDestination(file.name)}</span></div>)}</div>
      <p>{invalid ?? `Add to ${device.name}?`}</p>
      <div ref={prompt} className="flex flex-wrap items-center gap-2">
        {!invalid && <Button size="sm" disabled={disabled} onClick={() => void run("import", () => send(queue))}>{queue.busy ? `Importing${progress !== undefined ? ` ${progress}%` : "…"}` : "Import"}</Button>}
        {!queue.busy && <Button size="sm" variant="ghost" onClick={() => { setError(""); onQueue(); }}><X />Cancel</Button>}
      </div>
    </div>}
    {(error || note) && <div ref={feedback}>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {note && <p role="status" className="text-xs text-muted-foreground">{note}</p>}
    </div>}
    {devices && <div className="flex flex-col gap-3 border-t border-border pt-3">
      {controlNames.map(key => {
        const control = devices.controls?.[key];
        if (!control) return null;
        return <div key={key} className="flex items-center gap-3">
          <label htmlFor={`device-${key}`} className="flex-1">{controlLabels[key]}{control.locked && <span className="block text-xs text-muted-foreground">{control.locked}</span>}</label>
          <Switch id={`device-${key}`} disabled={disabled || !!control.locked} checked={control.enabled}
            onCheckedChange={enabled => void run(key, async () => setDevices(await utility(sessionId, { type: "set", control: key, enabled })))} />
        </div>;
      })}
      {devices.changed && <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">Restores on disconnect</span>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void run("restore", async () => setDevices(await utility(sessionId, { type: "restore" })))}>Restore now</Button>
      </div>}
    </div>}
  </div>;
}
