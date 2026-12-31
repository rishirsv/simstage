// Mounted production React benchmark for ElementInspector (copy unchanged to baseline).
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ElementInspector } from "../src/components/element-inspector.js";
import type { ScreenElement } from "../src/elements.js";
import type { ViewerState } from "../src/viewer-controller.js";

function check(ok: unknown, msg: string) { if (!ok) throw new Error(msg); }
const pct = (s: number[], p: number) => s[Math.ceil(s.length * p) - 1]!;
const noop = () => {};

function measure(warmup: number, samples: number, fn: () => void, prep?: () => void) {
  for (let i = 0; i < warmup; i++) { prep?.(); fn(); }
  const times: number[] = [];
  for (let i = 0; i < samples; i++) {
    prep?.();
    const t0 = performance.now();
    fn();
    const ms = performance.now() - t0;
    check(Number.isFinite(ms) && ms >= 0, "invalid time " + ms);
    times.push(ms);
  }
  const sorted = [...times].sort((a, b) => a - b);
  return { n: samples, p50: pct(sorted, 0.5), p95: pct(sorted, 0.95), max: sorted.at(-1)! };
}

function makeElements(count: number): ScreenElement[] {
  const roles = ["Button", "StaticText", "Switch", "Link", "Cell"] as const;
  return Array.from({ length: count }, (_, i) => ({
    ref: `e${i + 1}`, role: roles[i % roles.length]!, label: `Row ${i}, Category ${i % 12}`, identifier: `com.example.row.${i}`,
    value: i % 3 === 0 ? `State ${i % 4}, Tier ${i % 3}` : undefined, placeholder: i % 25 === 0 ? `Search slot ${i}` : undefined,
    disabled: i % 29 === 0 || undefined, selected: i % 17 === 0 || undefined,
    frame: { x: (i % 20) * 50, y: 108 + Math.floor(i / 20) * 12, width: 48, height: 11 },
    point: { x: (i % 20) * 50 + 24, y: 114 + Math.floor(i / 20) * 12 },
  }));
}

function makeState(accessibilityEnabled = true): ViewerState {
  const device = { id: "SIM-1", name: "iPad Pro", kind: "simulator" as const, family: "tablet" as const, platform: "iOS", runtime: "iOS 26.0", state: "Booted", available: true };
  const session = { id: "sess-1", device, accessibilityEnabled };
  return {
    hub: { devices: [device], sessions: [session], warnings: [] }, session,
    capture: { session, capturedAt: "2026-12-31T08:00:00.000Z", settled: true, coordinateSpace: { width: 1032, height: 1376 }, snapshot: 1, bundleId: "com.example.Bench" },
    selectedDeviceId: device.id, initialized: true, busy: false, ended: false, liveEnabled: true, inputReady: true,
    refreshing: false, targetsReady: true, targetsMoving: false, connecting: false, videoRetrying: false, videoReady: true, liveInput: true,
    videoFps: 60, videoCodec: "HEVC", videoDimensions: { width: 2064, height: 2752 }, videoMessage: "Live video · HEVC · 60 fps", videoError: false,
    notice: "", noticeError: false, settings: { appearance: "light" }, contextEnabled: false, attachmentStatus: "", attached: false,
  };
}

function Host(props: { state: ViewerState; elements: ScreenElement[]; selected?: ScreenElement; query: string; inspecting: boolean; hoverTick: number }) {
  return createElement("div", { "data-hover-tick": props.hoverTick },
    createElement(ElementInspector, {
      state: props.state, elements: props.elements, selected: props.selected, query: props.query, inspecting: props.inspecting,
      onQuery: noop, onSelect: noop, onHover: noop, onInspect: noop, mappingReady: true,
    }),
  );
}

const out = document.createElement("pre");
out.id = "bench-out";
const container = document.createElement("div");
container.style.cssText = "width:340px;height:640px;overflow:auto";
document.body.append(out, container);
const root = createRoot(container);

try {
  const count = location.search === "?small" ? 80 : 2000;
  const elements = makeElements(count);
  const baseState = makeState(true);
  const rowA = elements[42]!, rowB = elements.at(-1)!;
  let cur = { state: baseState, elements, selected: undefined as ScreenElement | undefined, query: "", inspecting: false, hoverTick: 0 };
  const commit = (patch: Partial<typeof cur>) => { cur = { ...cur, ...patch }; flushSync(() => root.render(createElement(Host, cur))); };

  commit({});
  check(container.querySelectorAll(".element-row").length === count, "all rows must mount");
  check(container.querySelector("#tree-summary")?.textContent === `${count} elements`, "unfiltered summary mismatch");

  let tick = 0;
  const rows = [
    { name: `fps-publish (20 ticks, ${count} rows)`, unit: "ms/20-ticks", ...measure(3, 15, () => { for (let i = 0; i < 20; i++) commit({ state: { ...baseState, videoFps: 30 + (++tick % 30), videoMessage: `Live video · ${tick}` } }); }) },
    { name: `parent-hover (20 updates, ${count} rows)`, unit: "ms/20-hovers", ...measure(3, 15, () => { for (let i = 0; i < 20; i++) commit({ hoverTick: ++tick }); }) },
    { name: `select-row (unfiltered, ${count} rows)`, unit: "ms/select", ...measure(3, 20, () => commit({ selected: cur.selected === rowA ? rowB : rowA })) },
    { name: `inspect-toggle (${count} rows)`, unit: "ms/toggle", ...measure(3, 20, () => commit({ inspecting: !cur.inspecting })) },
  ];

  commit({ selected: rowA, inspecting: true, query: "" });
  check(container.querySelector(`[data-element-ref="${rowA.ref}"]`)?.getAttribute("aria-pressed") === "true", "selected row aria-pressed");
  check(container.querySelector(`[data-element-ref="${rowB.ref}"]`)?.getAttribute("aria-pressed") === "false", "unselected row aria-pressed");
  check(container.querySelector(".element-detail h3")?.textContent === rowA.label && Boolean(container.querySelector("#tap-element")), "detail pane missing");
  check(container.querySelector("#inspect")?.getAttribute("aria-pressed") === "true", "inspect toggle aria-pressed");

  const typing = ["r", "ro", "row", "row ", "row 4", "row 42", "row 42,"];
  rows.push({ name: `filter-typing (7 keys, ${count} rows)`, unit: "ms/7-keys", ...measure(2, 12, () => {
    for (const q of typing) commit({ query: q });
  }, () => commit({ query: "", selected: undefined })) });
  check(container.querySelectorAll(".element-row").length === 1 && container.querySelector("#tree-summary")?.textContent === "1 element", "filtered count mismatch");
  check(container.querySelector(".element-row")?.getAttribute("data-element-ref") === rowA.ref, "filtered target ref mismatch");

  commit({ query: "zzz-no-match" });
  check(container.querySelectorAll(".element-row").length === 0 && container.querySelector(".pane-empty")?.textContent === "No matching elements", "empty filter mismatch");
  commit({ query: "", elements: makeElements(2) });
  commit({ query: "row 1," });
  check(container.querySelectorAll(".element-row").length === 1 && container.querySelector(".element-row")?.getAttribute("data-element-ref") === "e2", "new capture filter cache mismatch");
  const replacement = makeElements(2);
  replacement[1]!.label = "Reconnected";
  commit({ elements: replacement });
  check(!container.querySelector(".element-row"), "stale match after reconnect");
  commit({ query: "" });
  check(container.querySelector('[data-element-ref="e2"] .element-label')?.textContent === "Reconnected", "reused ref after reconnect");
  commit({ state: makeState(false) });
  check(container.textContent?.includes("The agent sees screenshots only."), "disabled accessibility view mismatch");

  const lines = ["Scenario".padEnd(38) + "Unit".padEnd(14) + "n".padStart(4) + "p50".padStart(9) + "p95".padStart(9) + "max".padStart(9), "-".repeat(83),
    ...rows.map(r => r.name.padEnd(38) + r.unit.padEnd(14) + String(r.n).padStart(4) + r.p50.toFixed(3).padStart(9) + r.p95.toFixed(3).padStart(9) + r.max.toFixed(3).padStart(9)),
    "All mounted DOM correctness checks passed."];
  out.textContent = lines.join("\n");
  console.log(out.textContent);
  Object.assign(globalThis, { __BENCH_RESULT__: { ok: true, rows, text: out.textContent } });
  document.title = "BENCH_DONE";
} catch (err) {
  out.textContent = `BENCH_FAIL: ${err instanceof Error ? err.stack ?? err.message : String(err)}`;
  console.error(out.textContent);
  Object.assign(globalThis, { __BENCH_RESULT__: { ok: false, error: out.textContent } });
  document.title = "BENCH_FAIL";
} finally { root.unmount(); }
