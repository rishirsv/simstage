import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ListTree, MonitorCog, SlidersHorizontal, X } from "lucide-react";
import { Button } from "./ui/button.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.js";
import { TooltipProvider } from "./ui/tooltip.js";
import { CaptureTools, useStepsActive } from "./capture-tools.js";
import { DeviceBar } from "./device-bar.js";
import { DeviceControls } from "./device-controls.js";
import { DeviceOps, type ImportQueue } from "./device-ops.js";
import { DeviceSettings } from "./device-settings.js";
import { ElementInspector } from "./element-inspector.js";
import { ScreenViewer, type Panel } from "./screen-viewer.js";
import { useViewport } from "./viewport.js";
import { summarizeHierarchy, type ScreenElement } from "../elements.js";
import { elementAtPoint } from "../screen-mapping.js";
import { getSnapshot, setAccessibility, setInspectorMode, setTargetsVisible, subscribe } from "../viewer-controller.js";

export function SimStage() {
  const state = useSyncExternalStore(subscribe, getSnapshot);
  const viewport = useViewport(state);
  const recordingSteps = useStepsActive();
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<ScreenElement>();
  const [hover, setHover] = useState<ScreenElement>();
  const [inspecting, setInspecting] = useState(false);
  const [agentView, setAgentView] = useState(false);
  const [typing, setTyping] = useState(false);
  const [panel, setPanel] = useState<Panel>();
  const simulator = state.session?.device.kind === "simulator";
  const [imports, setImports] = useState<ImportQueue>();
  const current = imports?.sessionId === state.session?.id ? imports : undefined;
  const canDrop = simulator && state.session?.device.platform === "iOS" && state.inputReady && !state.busy && !current?.busy;
  const visible = agentView || inspecting || panel === "elements";
  const hierarchy = visible && state.session?.accessibilityEnabled && state.targetsReady ? state.capture?.hierarchy : undefined;
  const bounds = viewport.logical;
  const mappingReady = Boolean(bounds && state.targetsReady);
  const elements = useMemo(() => hierarchy && bounds ? summarizeHierarchy(hierarchy, bounds).elements : [], [hierarchy, state.capture?.snapshot, bounds?.width, bounds?.height]);
  // Only a selection from this exact observation can mark the screen or issue a tap.
  const selected = selection && elements.includes(selection) ? selection : undefined;
  const hovered = hover && elements.includes(hover) ? hover : undefined;

  useEffect(() => { setPanel(undefined); setImports(undefined); setQuery(""); setInspecting(false); setAgentView(false); setTyping(false); }, [state.session?.id]);
  useEffect(() => { setSelection(undefined); setHover(undefined); }, [elements, state.capture?.snapshot, state.session?.id]);
  useEffect(() => { if (!state.session?.accessibilityEnabled) setAgentView(false); }, [state.session?.accessibilityEnabled]);
  useEffect(() => { if (!mappingReady || panel !== "elements") setInspecting(false); }, [mappingReady, panel]);
  useEffect(() => { setTargetsVisible(visible || recordingSteps); }, [visible, recordingSteps, state.session?.id]);
  useEffect(() => {
    setInspectorMode(inspecting, point => {
      setSelection(elementAtPoint(elements, point));
      setHover(undefined);
      setQuery("");
      setInspecting(false);
    });
  }, [inspecting, elements]);

  function openPanel(value?: Panel) {
    setPanel(value);
    setSelection(undefined);
    setHover(undefined);
  }
  async function showAgentView(value: boolean) {
    if (value && !state.session?.accessibilityEnabled) {
      await setAccessibility(true);
      const session = getSnapshot().session;
      if (!session?.accessibilityEnabled || session.id !== state.session?.id) return;
    }
    setAgentView(value);
    setHover(undefined);
  }

  const controls = state.session && <DeviceControls key={state.session.id} state={state} viewport={viewport} typing={typing} agentView={agentView} panel={panel} onTyping={setTyping} onAgentView={value => void showAgentView(value)} onPanel={openPanel} />;
  return <TooltipProvider delayDuration={400}><div className="hub" data-connected={Boolean(state.session)} aria-busy={state.busy}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = canDrop ? "copy" : "none";
    }}
    onDrop={event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      if (!canDrop || !state.session) return;
      openPanel("tools");
      setImports({ sessionId: state.session.id, files: Array.from(event.dataTransfer.files) });
    }}>
    <DeviceBar state={state} controls={controls} />
    <div className="workspace">
      <ScreenViewer state={state} viewport={viewport} elements={elements} highlight={hovered ?? selected} hovered={hovered} agentView={agentView} inspecting={inspecting}
        typing={typing} onHover={setHover} onTyping={setTyping} />
      {state.session && panel && <aside className="panel" aria-label="Device inspection and settings">
        <Tabs value={panel} onValueChange={value => openPanel(value as Panel)}>
          <div className="panel-head">
            <TabsList variant="line">
              <TabsTrigger value="elements" aria-label="Elements" title="Elements"><ListTree /><span>Elements</span></TabsTrigger>
              <TabsTrigger value="appearance" aria-label="Appearance" title="Appearance"><SlidersHorizontal /><span>Appearance</span></TabsTrigger>
              {simulator && <TabsTrigger value="tools" aria-label="Tools" title="Simulator tools"><MonitorCog /><span>Tools</span></TabsTrigger>}
            </TabsList>
            <Button variant="ghost" size="icon-sm" aria-label="Close panel" onClick={() => openPanel()}><X /></Button>
          </div>
          <TabsContent value="elements"><ElementInspector state={state} elements={elements} selected={selected} query={query} inspecting={inspecting} onQuery={value => { setSelection(undefined); setQuery(value); }} onSelect={setSelection} onHover={setHover} onInspect={setInspecting} mappingReady={mappingReady} /></TabsContent>
          <TabsContent value="appearance"><DeviceSettings state={state} /></TabsContent>
          {simulator && <TabsContent value="tools"><DeviceOps key={state.session.id} state={state} queue={current} onQueue={setImports} /></TabsContent>}
        </Tabs>
      </aside>}
    </div>
    <CaptureTools state={state} />
  </div></TooltipProvider>;
}
