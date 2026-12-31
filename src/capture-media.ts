import { connectedCall, decodeBase64, hostForDownloads, resultData } from "./viewer-controller.js";
import { HIERARCHY_META_KEY, type CaptureState } from "./shared.js";
import type { Rect } from "./elements.js";

type Result = Awaited<ReturnType<typeof connectedCall>>;

/** Use the selected device's lossless still, never the fitted, lossy video surface. */
export function screenResult(result: Result) {
  const data = resultData(result) as unknown as CaptureState;
  const hierarchy = result._meta?.[HIERARCHY_META_KEY];
  const image = result.content.find(item => item.type === "image");
  if (!data?.coordinateSpace || !image || image.type !== "image" || !["image/png", "image/jpeg"].includes(image.mimeType)) {
    throw new Error("The device did not return a screenshot.");
  }
  return {
    capture: { ...data, ...(typeof hierarchy === "string" ? { hierarchy } : {}) },
    image: `data:${image.mimeType};base64,${image.data}`,
  };
}

/** A continuously animating app can have stable controls. Confirm the
 * destination with a fresh tree, without repeating the tap or its image. */
export async function stepResult(result: Result, sessionId: string) {
  const frame = screenResult(result);
  const { capture } = frame;
  if (capture.session?.id !== sessionId) throw new Error("The selected device changed.");
  if (capture.settled === false) {
    const checked = resultData(await connectedCall("device_capture", {
      screenshot: "never", accessibilityEnabled: true, updateAccessibilityPreference: false,
    }, { sessionId })) as CaptureState | undefined;
    if (checked?.session?.id !== sessionId || capture.snapshot === undefined || checked.snapshot !== capture.snapshot) {
      throw new Error("The controls changed. Check the result before continuing.");
    }
  }
  return frame;
}

function contextFor(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("This viewer cannot render the capture.");
  return context;
}

async function imageElement(src: string) {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

export async function screenshot(sessionId: string) {
  // Xcode's accessibility image can be point-sized even at full resolution.
  // Ask for the device pixels without changing the viewer's Elements setting.
  const result = await connectedCall("device_capture", {
    accessibilityEnabled: false, updateAccessibilityPreference: false, resolution: "full", screenshot: "always",
  }, { sessionId });
  const { image } = screenResult(result);
  if (image.startsWith("data:image/png;")) {
    return new Blob([decodeBase64(image.slice(image.indexOf(",") + 1))], { type: "image/png" });
  }
  const source = await imageElement(image);
  const ctx = contextFor(source.naturalWidth, source.naturalHeight);
  ctx.drawImage(source, 0, 0);
  return new Promise<Blob>((resolve, reject) => ctx.canvas.toBlob(blob =>
    blob ? resolve(blob) : reject(new Error("Could not create the PNG.")), "image/png"));
}

/** Keep field pixels out of step thumbnails, including inactive search bars. */
export async function stepImage(frame: ReturnType<typeof screenResult>, fields: Rect[]) {
  const image = await imageElement(frame.image);
  const { width, height } = frame.capture.coordinateSpace;
  const ctx = contextFor(Math.round(width), Math.round(height));
  ctx.drawImage(image, 0, 0, width, height);
  for (const field of fields) ctx.fillRect(field.x, field.y, field.width, field.height);
  return ctx.canvas.toDataURL("image/png");
}

export async function download(blob: Blob, extension: string) {
  const name = `Sim Stage ${new Date().toISOString().replaceAll(":", "-")}.${extension}`;
  const host = hostForDownloads();
  if (host) {
    if (!host.getHostCapabilities()?.downloadFile) throw new Error("This host cannot save files. Use the standalone preview.");
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]!);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    const { isError } = await host.downloadFile({ contents: [{ type: "resource",
      resource: { uri: `file:///${encodeURIComponent(name)}`, mimeType: blob.type, blob: base64 } }] });
    if (isError) throw new Error("The file was not saved.");
    return;
  }
  const link = document.createElement("a");
  link.download = name;
  link.href = URL.createObjectURL(blob);
  try { link.click(); }
  finally { setTimeout(() => URL.revokeObjectURL(link.href), 0); }
}

export type Recording = { video?: Blob; error?: string };

/** Keep a fixed encoder size across rotations. Only copy device pixels, never overlays or another session. */
export function recordVideo(source: HTMLCanvasElement, live: () => boolean, complete: (result: Recording) => void) {
  if (typeof MediaRecorder === "undefined" || !source.captureStream) throw new Error("This viewer cannot record video.");
  const context = contextFor(source.width, source.height);
  const { canvas } = context;
  const stream = canvas.captureStream(30);
  const chunks: Blob[] = [];
  let frames = 0;
  let error: string | undefined;
  let timer: ReturnType<typeof setInterval>;
  let recorder: MediaRecorder;
  function cleanup() {
    clearInterval(timer);
    for (const track of stream.getTracks()) track.stop();
    document.removeEventListener("visibilitychange", visibility);
  }
  function stop(reason?: string) {
    if (reason) error = reason;
    if (recorder.state !== "inactive") recorder.stop();
    cleanup();
  }
  function visibility() { if (document.hidden) stop("Recording stopped when the viewer was hidden."); }
  function draw() {
    if (!live()) {
      stop("Recording stopped when live video ended.");
      return;
    }
    // A resize may briefly restart the decoder. Leave the last complete frame intact.
    if (source.hidden || !source.width || !source.height) return;
    const scale = Math.min(canvas.width / source.width, canvas.height / source.height);
    const w = source.width * scale, h = source.height * scale;
    if (w < canvas.width || h < canvas.height) context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
    frames++;
  }
  try {
    const mimeType = ["video/mp4", "video/webm"].find(type => MediaRecorder.isTypeSupported(type));
    recorder = new MediaRecorder(stream, { mimeType });
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onerror = () => stop("Video recording was interrupted.");
    recorder.onstop = () => {
      cleanup();
      // A single-frame MP4 from a rapid stop can have zero playable duration.
      if (frames < 2 || !chunks.length) return complete({ error: "Recording ended before a playable clip was captured." });
      const type = chunks[0]!.type.split(";")[0] || recorder.mimeType.split(";")[0];
      complete({ video: new Blob(chunks, { type }), error });
    };
    recorder.start(1000);
    document.addEventListener("visibilitychange", visibility);
    timer = setInterval(draw, 1000 / 30);
    draw();
  } catch (reason) {
    cleanup();
    throw reason;
  }
  return stop;
}
