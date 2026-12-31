import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "./ui/button.js";
import { FramePair, Review } from "./capture-review.js";
import { connectedCall, getSnapshot, performAction, setStepRecorder, showNotice, type ViewerState } from "../viewer-controller.js";
import { download, recordVideo, screenResult, screenshot, stepImage, stepResult, type Recording } from "../capture-media.js";
import { recordedStep, resolveTap, stepScreen, targetAt, verifyStep, type Step } from "../capture-steps.js";

type CaptureUI = {
  elapsed?: number;
  recording?: Recording;
  reviewing?: boolean;
  stepsSession?: string;
  steps: Step[];
  deviceId?: string;
  takingStep?: boolean;
};
let ui: CaptureUI = { steps: [] };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function update(patch: Partial<CaptureUI>) {
  ui = { ...ui, ...patch };
  listeners.forEach(listener => listener());
}

export const useRecording = () => useSyncExternalStore(subscribe, () => ui.elapsed);
export const useStepsActive = () => useSyncExternalStore(subscribe, () => Boolean(ui.stepsSession));
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

export async function saveScreenshot() {
  const { session, inputReady } = getSnapshot();
  if (!session || !inputReady) return;
  try { await download(await screenshot(session.id), "png"); }
  catch (error) { showNotice(message(error), true); }
}

let stop: (() => void) | undefined;
export function startRecording() {
  const { session, videoReady, liveEnabled } = getSnapshot();
  const source = document.querySelector<HTMLCanvasElement>("#screen-video");
  if (stop || !session || !source || !videoReady || !liveEnabled) return;
  try {
    const start = performance.now();
    const finish = recordVideo(source, () => {
      const state = getSnapshot();
      return state.session?.id === session.id && !state.ended && state.liveEnabled && !state.videoError;
    }, recording => {
      clearInterval(timer);
      stop = undefined;
      update({ elapsed: undefined, recording });
    });
    const timer = setInterval(() => update({ elapsed: Math.floor((performance.now() - start) / 1000) }), 1000);
    stop = finish;
    update({ elapsed: 0 });
  } catch (error) { showNotice(message(error), true); }
}
export function stopRecording() { stop?.(); }
export function showSteps() { update({ reviewing: true, stepsSession: undefined }); }

export async function tapElement(ref: string) {
  if (!ui.stepsSession) return performAction({ type: "tap", element: { ref } });
  await recordTap({ ref });
}

async function recordTap(location: Parameters<typeof targetAt>[1]) {
  const { stepsSession: sessionId } = ui;
  const state = getSnapshot();
  if (!sessionId || state.session?.id !== sessionId || !state.inputReady) return;
  if (ui.takingStep || !state.targetsReady) { showNotice("Wait for the current controls before tapping.", true); return; }
  showNotice("");
  update({ takingStep: true });
  try {
    const visible = stepScreen(state.capture);
    const target = targetAt(visible, location);
    const before = screenResult(await connectedCall("device_capture", { resolution: "full", screenshot: "always" }, { sessionId }));
    const current = stepScreen(before.capture);
    if ("ref" in location && current.snapshot !== visible.snapshot) throw new Error("The screen changed. Check the target and tap again.");
    const previous = ui.steps.at(-1);
    if (previous) verifyStep(previous, current);
    const tap = resolveTap({ before: visible.screen, target }, current, "ref" in location ? undefined : location);
    if (sessionId !== ui.stepsSession) return;
    const result = await connectedCall("device_action", { ...tap, settle: true, resolution: "full", screenshot: "always" }, { sessionId });
    const after = await stepResult(result, sessionId);
    const destination = stepScreen(after.capture);
    const images = await Promise.all([stepImage(before, current.fields), stepImage(after, destination.fields)]);
    const step = recordedStep(target, current, destination, images);
    update({ steps: [...ui.steps, step] });
  } catch (error) { showNotice(message(error), true); }
  finally { update({ takingStep: false }); }
}

function ReviewVideo({ recording }: { recording: Recording }) {
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState(recording.error);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!recording.video) return;
    const src = URL.createObjectURL(recording.video);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [recording]);
  function dismiss() { if (!saving) update({ recording: undefined }); }
  async function save(video: Blob) {
    setSaving(true);
    try { await download(video, video.type === "video/mp4" ? "mp4" : "webm"); update({ recording: undefined }); }
    catch (error) { setError(message(error)); setSaving(false); }
  }
  return <Review title="Recording">
    {url && <video controls playsInline src={url} className="max-h-[55dvh] w-full rounded-lg bg-black object-contain" />}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="ghost" disabled={saving} onClick={dismiss}>{recording.video ? "Discard" : "Close"}</Button>
      {recording.video && <Button disabled={saving} onClick={() => void save(recording.video!)}>Save video</Button>}
    </div>
  </Review>;
}

function ReviewSteps({ state }: { state: ViewerState }) {
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState<"replay" | "export">();
  const busy = !!pending;
  const cancel = useRef(false);
  useEffect(() => () => { cancel.current = true; }, []);
  const { session } = state;
  const canRun = session?.device.kind === "simulator" && session.accessibilityEnabled && state.inputReady;
  const { steps, takingStep } = ui;
  const sameDevice = !steps.length || ui.deviceId === session?.device.id;
  const close = () => { cancel.current = true; update({ reviewing: false }); };
  async function replay() {
    if (!session || !canRun || !sameDevice) return;
    setPending("replay");
    const sessionId = session.id;
    try {
      for (const [index, step] of steps.entries()) {
        setStatus(`Checking step ${index + 1} of ${steps.length}…`);
        const screen = screenResult(await connectedCall("device_capture", { screenshot: "always" }, { sessionId }));
        if (cancel.current) return;
        const tap = resolveTap(step, stepScreen(screen.capture));
        const result = await connectedCall("device_action", { ...tap, settle: true, screenshot: "always" }, { sessionId });
        if (cancel.current) return;
        const after = await stepResult(result, sessionId);
        if (cancel.current) return;
        verifyStep(step, stepScreen(after.capture));
      }
      setStatus(`Verified ${steps.length} of ${steps.length}.`);
    } catch (error) { setStatus(`Replay stopped. ${message(error)}`); }
    finally { setPending(undefined); }
  }
  async function save() {
    setPending("export");
    try {
      await download(new Blob([JSON.stringify({ steps }, null, 2)], { type: "application/json" }), "json");
      setStatus("Export requested.");
    } catch (error) { setStatus(message(error)); }
    finally { setPending(undefined); }
  }
  return <Review title="Steps" close={pending === "export" ? undefined : close}>
    {steps.length ? <ol className="grid max-h-[50dvh] gap-4 overflow-auto">
      {steps.map(({ target, before, after, images, appeared }, index) => <li key={index} className="min-w-0">
        <p className="mb-1 wrap-anywhere">{index + 1}. Tap {target.label}
          {(appeared?.label || before.app !== after.app && after.name !== target.label && after.name) &&
            <span className="text-muted-foreground"> → {appeared?.label || after.name}</span>}
        </p>
        <FramePair before={images[0]} after={images[1]} />
      </li>)}
    </ol> : <p>Tap labeled controls to save a sequence with before and after screenshots.</p>}
    {takingStep && <p role="status">Checking the last tap…</p>}
    {status && <p role="status" className="wrap-anywhere">{status}</p>}
    {!sameDevice ? <p>Reconnect the original simulator to replay.</p> :
      !canRun && <p>Resume a simulator with Elements enabled.</p>}
    <div className="flex flex-wrap justify-end gap-2">
      {steps.length > 0 && <Button variant="ghost" disabled={busy || takingStep} onClick={() => update({ steps: [], reviewing: false, deviceId: undefined })}>Discard</Button>}
      <Button variant="ghost" disabled={pending === "export"} onClick={close}>{pending === "replay" ? "Stop" : "Close"}</Button>
      {steps.length > 0 ? <>
        <Button variant="outline" disabled={busy || takingStep} onClick={() => void save()}>Export steps</Button>
        <Button disabled={busy || takingStep || !canRun || !sameDevice} onClick={() => void replay()}>Replay</Button>
      </> : <Button disabled={busy || takingStep || !canRun} onClick={() => update({ stepsSession: session!.id, deviceId: session!.device.id, reviewing: false })}>Start steps</Button>}
    </div>
  </Review>;
}

/** Kept mounted across toolbar moves so narrowing the window never loses a recording. */
export function CaptureTools({ state }: { state: ViewerState }) {
  const { stepsSession, recording, reviewing } = useSyncExternalStore(subscribe, () => ui);
  useEffect(() => () => stopRecording(), []);
  useEffect(() => {
    if (!stepsSession) return;
    if (state.session?.id !== stepsSession || !state.liveEnabled || !state.session.accessibilityEnabled) {
      update({ stepsSession: undefined });
      return;
    }
    setStepRecorder(recordTap);
    return () => setStepRecorder(undefined);
  }, [stepsSession, state.session?.id, state.liveEnabled, state.session?.accessibilityEnabled]);
  if (recording) return <ReviewVideo recording={recording} />;
  if (reviewing) return <ReviewSteps state={state} />;
  return null;
}
