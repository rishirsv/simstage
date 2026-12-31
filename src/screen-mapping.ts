import type { Rect, ScreenElement } from "./elements.js";
import type { DeviceOperationResult } from "./device-ops-shared.js";

type Point = { x: number; y: number };
type Bounds = { width: number; height: number };

export type ViewerDisplay = Bounds & { availLeft?: number; availTop?: number; dpr: number };

/** Desktop coordinates are Mac points. The browser's available origin can be
 * inside a display's frame because the menu bar or Dock occupies an edge. */
export function physicalScale(displays: DeviceOperationResult["displays"], screen: ViewerDisplay) {
  const { width, height, availLeft, availTop, dpr } = screen;
  if (!Array.isArray(displays) || !displays.length || !displays.every(d => d && [d.x, d.y, d.width, d.height].every(Number.isFinite) && d.width > 0 && d.height > 0)) {
    throw new Error("This Mac did not report usable display dimensions.");
  }
  const sized = displays.filter(d => d.width === width && d.height === height);
  const candidates = availLeft === undefined || availTop === undefined ? sized : (sized.length ? sized : displays).filter(d =>
    availLeft >= d.x && availLeft < d.x + d.width && availTop >= d.y && availTop < d.y + d.height);
  if (candidates.length !== 1) throw new Error("Could not identify this display. Move the window onto one screen and choose Physical size again.");
  const pixels = candidates[0].pixelsPerPoint;
  const scale = pixels / dpr;
  if (!Number.isFinite(pixels) || pixels <= 0 || !Number.isFinite(scale) || scale <= 0) throw new Error("This display did not report a usable physical size.");
  return scale;
}

/** CSS pixels map to logical device points, independently of screenshot scale. */
export function screenToDevicePoint(point: Point, screen: { left: number; top: number; width: number; height: number }, bounds: Bounds): Point | undefined {
  if (screen.width <= 0 || screen.height <= 0 || bounds.width <= 0 || bounds.height <= 0) return;
  return {
    x: Math.max(0, Math.min(bounds.width - 1, (point.x - screen.left) / screen.width * bounds.width)),
    y: Math.max(0, Math.min(bounds.height - 1, (point.y - screen.top) / screen.height * bounds.height)),
  };
}

/** Clip partially visible elements before positioning an overlay in percentages. */
export function screenElementRect(frame: Rect, bounds: Bounds): Rect | undefined {
  if (bounds.width <= 0 || bounds.height <= 0) return;
  const left = Math.max(0, frame.x);
  const top = Math.max(0, frame.y);
  const right = Math.min(bounds.width, frame.x + frame.width);
  const bottom = Math.min(bounds.height, frame.y + frame.height);
  if (right <= left || bottom <= top) return;
  return { x: left / bounds.width * 100, y: top / bounds.height * 100, width: (right - left) / bounds.width * 100, height: (bottom - top) / bounds.height * 100 };
}

/** The smallest containing element avoids selecting a container over its control. */
export function elementAtPoint(elements: ScreenElement[], point: Point): ScreenElement | undefined {
  return elements.filter(({ frame }) => point.x >= frame.x && point.x <= frame.x + frame.width && point.y >= frame.y && point.y <= frame.y + frame.height)
    .sort((left, right) => left.frame.width * left.frame.height - right.frame.width * right.frame.height)[0];
}
