import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Check, Hand, LoaderCircle, Minus, Plus, ZoomIn } from "lucide-react";
import { Popover } from "radix-ui";
import { Button } from "./ui/button.js";
import { minStreamDimension, maxStreamDimension } from "../shared.js";
import { physicalScale, type ViewerDisplay } from "../screen-mapping.js";
import type { DeviceOperationResult } from "../device-ops-shared.js";
import { coordinateSpaceMatchesFrame } from "../video-player.js";
import { wheelPixels, type Point } from "../viewer-input.js";
import { connectedCall, resultData, type ViewerState } from "../viewer-controller.js";

type Scale = number | "fit";
type View = { scale: Scale; display?: ViewerDisplay; measuring?: boolean; sizeError?: string };

function currentDisplay(): ViewerDisplay {
  const { width, height, availLeft, availTop } = window.screen as Screen & { availLeft?: number; availTop?: number };
  return { width, height, availLeft, availTop, dpr: window.devicePixelRatio };
}

// One scale (CSS pixels per device point) keeps the image, overlays and input
// on the same rectangle. Fit follows the container. Explicit sizes stay fixed.
export function useViewport(state: ViewerState) {
  const stage = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const offset = useRef<Point>({ x: 0, y: 0 });
  const [area, setArea] = useState({ width: 0, height: 0 });
  const [{ scale, display, measuring, sizeError }, setView] = useState<View>({ scale: "fit" });
  const [pan, setPan] = useState(false);
  const device = state.session?.device;
  const supportsPhysical = device?.kind === "simulator" && device.platform === "iOS";
  const physical = Boolean(display && !measuring);
  const { videoDimensions: video } = state;
  const bounds = state.capture?.coordinateSpace;
  const logical = bounds && (!video || coordinateSpaceMatchesFrame(bounds, video)) ? bounds : undefined;
  const shape = logical ?? video;
  const ready = Boolean(logical && area.width && area.height);
  const fit = ready && logical ? Math.min(area.width / logical.width, area.height / logical.height) : 1;
  // Zoom across the available range of stream requests, always allowing both
  // a fitted frame and the device's logical size even on very small displays.
  const edge = logical ? Math.max(logical.width, logical.height) * window.devicePixelRatio : 1;
  const min = Math.min(1, fit, minStreamDimension / edge);
  const max = Math.max(1, fit, maxStreamDimension / edge);
  const atFit = scale === "fit" || !ready;
  const shown = atFit ? fit : display ? scale : Math.min(max, Math.max(min, scale));
  // A 16:9 iPhone display (including SE) has square corners in both orientations.
  const squareCorners = device?.family === "phone" && shape &&
    coordinateSpaceMatchesFrame(shape, shape.width > shape.height ? { width: 16, height: 9 } : { width: 9, height: 16 });
  const style = shape && {
    "--ratio": shape.width / shape.height,
    "--screen-radius": squareCorners ? "0px" : undefined,
    "--max-w": atFit ? "100cqw" : `${shape.width * shown}px`,
    "--max-h": atFit ? "100cqh" : `${shape.height * shown}px`,
  } as CSSProperties;
  const xLimit = !atFit && logical ? Math.max(0, logical.width * shown - area.width) / 2 : 0;
  const yLimit = !atFit && logical ? Math.max(0, logical.height * shown - area.height) / 2 : 0;
  const canPan = xLimit + yLimit > 0;

  function move({ x, y }: Point) {
    offset.current = { x: Math.max(-xLimit, Math.min(xLimit, x)), y: Math.max(-yLimit, Math.min(yLimit, y)) };
    frame.current!.style.translate = `${offset.current.x}px ${offset.current.y}px`;
  }
  function zoom(by: number) {
    if (!ready) return;
    setView(current => {
      const from = current.scale === "fit" ? fit : current.scale;
      const next = Math.min(max, Math.max(min, from * by));
      return { scale: next === fit ? "fit" : next };
    });
  }

  function setScale(scale: Scale) { setView({ scale }); }
  function measure() { setView({ scale, display: currentDisplay(), measuring: true }); }
  useLayoutEffect(() => { setScale("fit"); setPan(false); }, [state.session?.id]);
  // Keep the existing view usable while measuring. A later choice, display
  // change or session switch supersedes any in-flight request.
  useEffect(() => {
    if (!display) return;
    let active = true;
    function update(change: Partial<View>) {
      if (active) setView(view => view.display === display ? { scale: view.scale, ...change } : view);
    }
    const moved = () => {
      const next = currentDisplay();
      if (next.width === display.width && next.height === display.height && next.dpr === display.dpr &&
          next.availLeft === display.availLeft && next.availTop === display.availTop) return false;
      update({ display: next, measuring: true });
      return true;
    };
    void connectedCall("simulator_utilities", { operation: { type: "displays" } }, { sessionId: state.session?.id })
      .then(result => {
        if (!active || moved()) return;
        const data = resultData(result) as DeviceOperationResult | undefined;
        update({ display, scale: physicalScale(data?.displays, display) });
      })
      .catch(error => update({ sizeError: error instanceof Error ? error.message : String(error) }));
    const resolution = matchMedia(`(resolution: ${display.dpr}dppx)`);
    const screen = window.screen as Screen & Partial<EventTarget>;
    resolution.addEventListener("change", moved);
    screen.addEventListener?.("change", moved);
    window.addEventListener("resize", moved);
    window.addEventListener("focus", moved);
    // Some embedded browsers update the reported screen without a change event.
    document.documentElement.addEventListener("pointerenter", moved);
    return () => {
      active = false;
      resolution.removeEventListener("change", moved);
      screen.removeEventListener?.("change", moved);
      window.removeEventListener("resize", moved);
      window.removeEventListener("focus", moved);
      document.documentElement.removeEventListener("pointerenter", moved);
    };
  }, [display]);
  useLayoutEffect(() => {
    const resize = new ResizeObserver(([{ contentRect: { width, height } }]) => setArea({ width, height }));
    resize.observe(stage.current!);
    return () => resize.disconnect();
  }, []);
  useLayoutEffect(() => {
    move(offset.current);
    if (!canPan) setPan(false);
  }, [xLimit, yLimit]);

  useEffect(() => {
    const host = stage.current!;
    let drag: { id: number; x: number; y: number } | undefined;
    function begin(event: PointerEvent) {
      if (!canPan || drag || event.button !== 1 && !(pan && event.button === 0)) return;
      if (!(event.target instanceof Node) || !frame.current?.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      drag = { id: event.pointerId, x: event.clientX - offset.current.x, y: event.clientY - offset.current.y };
      host.setPointerCapture(event.pointerId);
    }
    function update(event: PointerEvent) {
      if (!drag || drag.id !== event.pointerId) return;
      event.stopPropagation();
      move({ x: event.clientX - drag.x, y: event.clientY - drag.y });
    }
    function end(event: PointerEvent) {
      if (event.pointerId === drag?.id) drag = undefined;
    }
    function wheel(event: WheelEvent) {
      if (frame.current?.hidden || !pan && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = wheelPixels(event, host.getBoundingClientRect());
      if (event.ctrlKey || event.metaKey) zoom(Math.exp(-delta.y * 0.004));
      else move({ x: offset.current.x - delta.x, y: offset.current.y - delta.y });
    }
    function key(event: KeyboardEvent) {
      if (!pan || !event.key.startsWith("Arrow")) return;
      event.preventDefault();
      event.stopPropagation();
      const { x, y } = offset.current;
      if (event.key === "ArrowLeft") move({ x: x + 40, y });
      if (event.key === "ArrowRight") move({ x: x - 40, y });
      if (event.key === "ArrowUp") move({ x, y: y + 40 });
      if (event.key === "ArrowDown") move({ x, y: y - 40 });
    }
    host.addEventListener("keydown", key, true);
    host.addEventListener("pointerdown", begin, true);
    host.addEventListener("pointermove", update, true);
    host.addEventListener("lostpointercapture", end, true);
    host.addEventListener("wheel", wheel, { capture: true, passive: false });
    return () => {
      if (drag && host.hasPointerCapture(drag.id)) host.releasePointerCapture(drag.id);
      host.removeEventListener("keydown", key, true);
      host.removeEventListener("pointerdown", begin, true);
      host.removeEventListener("pointermove", update, true);
      host.removeEventListener("lostpointercapture", end, true);
      host.removeEventListener("wheel", wheel, true);
    };
  }, [pan, xLimit, yLimit, min, max, fit, ready]);

  return { stage, frame, logical, shape, style, shown, setScale, pan, setPan, zoom, canPan, ready, atFit, min, max,
    supportsPhysical, physical, measure, measuring, sizeError, dismissSizeError: () => setScale(scale) };
}
export type Viewport = ReturnType<typeof useViewport>;

export function ZoomControl({ viewport }: { viewport: Viewport }) {
  const { shown, setScale, pan, setPan, zoom, canPan, ready, atFit, min, max } = viewport;
  const atActual = !atFit && !viewport.physical && shown === 1;
  const label = atFit ? "Fit" : viewport.physical ? "Physical" : atActual ? "1:1" : `${Math.round(shown * 100)}%`;
  return <Popover.Root modal>
    <Popover.Trigger asChild>
      <Button id="zoom" variant="ghost" size="icon" className="control-button" aria-label="Zoom" title={`Zoom · ${label}`} data-active={!atFit}>
        {viewport.measuring ? <LoaderCircle className="animate-spin" /> : pan ? <Hand /> : <ZoomIn />}
      </Button>
    </Popover.Trigger>
    <Popover.Portal><Popover.Content className="viewer-popover zoom-menu" align="end" sideOffset={6} collisionPadding={8} aria-label="Zoom" onCloseAutoFocus={event => {
      if (pan) { event.preventDefault(); viewport.frame.current?.focus({ preventScroll: true }); }
    }}>
      <div className="zoom-value">
        <Button id="zoom-out" variant="ghost" size="icon" aria-label="Zoom out" disabled={!ready || shown <= min} onClick={() => zoom(0.8)}><Minus /></Button>
        <output>{label}</output>
        <Button id="zoom-in" variant="ghost" size="icon" aria-label="Zoom in" disabled={!ready || shown >= max} onClick={() => zoom(1.25)}><Plus /></Button>
      </div>
      <Popover.Close id="fit" className="menu-action" aria-pressed={atFit} onClick={() => setScale("fit")}>Zoom to fit{atFit && <Check />}</Popover.Close>
      <Popover.Close id="actual" className="menu-action" aria-pressed={atActual} disabled={!ready} title="One device point per CSS pixel" onClick={() => setScale(1)}>1:1 points{atActual && <Check />}</Popover.Close>
      {viewport.supportsPhysical && <Popover.Close id="physical" className="menu-action" aria-pressed={viewport.physical} disabled={!ready || viewport.measuring} title="Estimated from the dimensions reported by your display and simulator" onClick={viewport.measure}>Physical size{viewport.physical && <Check />}</Popover.Close>}
      <Popover.Close id="pan" className="menu-action" aria-pressed={pan} disabled={!canPan} onClick={() => setPan(!pan)}>{pan ? "Send touches" : "Pan view"}<Hand /></Popover.Close>
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}
