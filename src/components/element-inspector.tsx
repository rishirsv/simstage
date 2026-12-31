import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { Crosshair, MousePointer2, RefreshCw, Search, X } from "lucide-react";
import { Button } from "./ui/button.js";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group.js";
import { Toggle } from "./ui/toggle.js";
import { tapElement } from "./capture-tools.js";
import type { ScreenElement } from "../elements.js";
import { refreshCapture, setAccessibility, type ViewerState } from "../viewer-controller.js";

const name = (item: ScreenElement) => item.label || item.placeholder || item.identifier || item.role;

const ElementRow = memo(function ElementRow({ item, selected, onSelect, onHover }: {
  item: ScreenElement; selected: boolean; onSelect: (element?: ScreenElement) => void; onHover: (element?: ScreenElement) => void;
}) {
  return <button type="button" className="element-row" data-element-ref={item.ref} aria-pressed={selected}
    onClick={() => { onSelect(item); onHover(undefined); }} onMouseEnter={() => onHover(item)} onMouseLeave={() => onHover(undefined)} onFocus={() => onHover(item)} onBlur={() => onHover(undefined)}>
    <span className="ref-badge">{item.ref}</span>
    <span className="element-copy"><span className="element-label" dir="auto">{name(item)}</span>
      <span className="element-meta">{item.role}{item.disabled ? " · disabled" : ""}{item.selected ? " · selected" : ""}{item.value ? ` · ${item.value}` : ""}</span>
    </span>
  </button>;
});

const ElementList = memo(function ElementList({ filtered, selectedRef, mappingReady, liveEnabled, hasFilter, onSelect, onHover }: {
  filtered: ScreenElement[]; selectedRef?: string; mappingReady: boolean; liveEnabled: boolean; hasFilter: boolean;
  onSelect: (element?: ScreenElement) => void; onHover: (element?: ScreenElement) => void;
}) {
  return <div className="element-list" aria-label="Screen elements" aria-busy={!mappingReady && liveEnabled}>
    {!mappingReady || !filtered.length ? <p className="pane-empty">{!liveEnabled ? "Paused" : !mappingReady ? "Reading the screen…" : hasFilter ? "No matching elements" : "No elements on this screen"}</p>
      : filtered.map(item => <ElementRow key={item.ref} item={item} selected={selectedRef === item.ref} onSelect={onSelect} onHover={onHover} />)}
  </div>;
});

export function ElementInspector({ state, elements, selected, query, inspecting, onQuery, onSelect, onHover, onInspect, mappingReady }: {
  state: ViewerState; elements: ScreenElement[]; selected?: ScreenElement; query: string; inspecting: boolean;
  onQuery: (value: string) => void; onSelect: (element?: ScreenElement) => void; onHover: (element?: ScreenElement) => void; onInspect: (value: boolean) => void; mappingReady: boolean;
}) {
  const enabled = state.session?.accessibilityEnabled;
  const disabled = !state.liveEnabled || state.busy || state.ended;
  const filter = query.trim().toLocaleLowerCase();
  const filtered = useMemo(() => filter ? elements.filter(item =>
    [item.ref, item.label, item.identifier, item.role, item.value, item.placeholder].some(value => value?.toLocaleLowerCase().includes(filter)),
  ) : elements, [elements, filter]);
  const observed = state.capture && new Date(state.capture.capturedAt).toLocaleTimeString();
  const detail = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!selected) return;
    detail.current?.scrollTo({ top: 0 });
    detail.current?.scrollIntoView({ block: "start" });
  }, [selected]);
  if (!enabled) return <div className="pane-empty">
    <p>The agent sees screenshots only.</p>
    <Button variant="outline" size="sm" disabled={disabled} onClick={() => void setAccessibility(true)}>Read elements</Button>
  </div>;
  return <div className="elements-pane">
    <div className="pane-toolbar">
      <InputGroup className="pane-search"><InputGroupAddon><Search /></InputGroupAddon><InputGroupInput id="tree-search" type="search" placeholder="Filter" aria-label="Filter elements" value={query} onChange={event => onQuery(event.target.value)} /></InputGroup>
      <Toggle id="inspect" size="sm" pressed={inspecting} disabled={disabled || !mappingReady} onPressedChange={onInspect} title="Pick an element on the screen" aria-label="Pick an element on the screen"><Crosshair /></Toggle>
      <Button id="capture" variant="ghost" size="icon-sm" disabled={disabled} onClick={() => void refreshCapture()} title="Read the screen again" aria-label="Read the screen again"><RefreshCw /></Button>
    </div>
    <ElementList filtered={filtered} selectedRef={selected?.ref} mappingReady={mappingReady} liveEnabled={state.liveEnabled} hasFilter={Boolean(filter)} onSelect={onSelect} onHover={onHover} />
    {selected && mappingReady && <div className="element-detail" ref={detail}>
      <div className="element-detail-heading">
        <span className="ref-badge">{selected.ref}</span>
        <h3 dir="auto">{name(selected)}</h3>
        <Button id="tap-element" size="sm" disabled={disabled || !state.inputReady || selected.disabled} onClick={() => void tapElement(selected.ref)}><MousePointer2 />Tap</Button>
        <Button size="icon-sm" variant="ghost" aria-label="Close element details" onClick={() => { onSelect(undefined); onHover(undefined); }}><X /></Button>
      </div>
      <dl className="element-properties">
        <dt>Role</dt><dd>{selected.role}</dd>
        {selected.identifier && <><dt>Identifier</dt><dd>{selected.identifier}</dd></>}
        {selected.value && <><dt>Value</dt><dd>{selected.value}</dd></>}
        <dt>Size</dt><dd>{Math.round(selected.frame.width)} × {Math.round(selected.frame.height)} pt</dd>
        <dt>Tap point</dt><dd>{selected.point.x}, {selected.point.y}</dd>
      </dl>
    </div>}
    <div className="pane-footer">
      <p className="pane-summary" id="tree-summary" title={observed && `Updated ${observed}`}>{mappingReady && `${filtered.length} ${filtered.length === 1 ? "element" : "elements"}`}</p>
      <Button id="accessibility" variant="link" size="xs" className="pane-footer-action" disabled={disabled} onClick={() => void setAccessibility(false)}>Send screenshots only</Button>
    </div>
  </div>;
}
