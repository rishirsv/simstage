import { useEffect, useRef, useSyncExternalStore } from "react";
import { ArrowUpRight, Moon, Sun } from "lucide-react";
import { Button } from "./ui/button.js";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "./ui/field.js";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import { Switch } from "./ui/switch.js";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group.js";
import { textSizeSchema, type DeviceSettings as Settings } from "../shared.js";
import { changeSettings, connectedCall, performAction, setSettingsOpen, type ViewerState } from "../viewer-controller.js";
import { screenResult } from "../capture-media.js";
import { restoreComparison, type Comparison } from "../capture-comparison.js";
import { FramePair } from "./capture-review.js";

const preferences = [
  { key: "reduceMotion", id: "reduce-motion", label: "Reduce Motion" },
  { key: "reduceTransparency", id: "reduce-transparency", label: "Reduce Transparency" },
  { key: "increasedContrast", id: "increased-contrast", label: "Increase Contrast" },
] as const;
const textSizeLabel = (value: string) => value.replace(/^accessibility-/, "Accessibility ").replaceAll("-", " ").replace(/^./, letter => letter.toUpperCase());
const names = { appearance: "Appearance", textSize: "Text size", reduceMotion: "Reduce Motion", reduceTransparency: "Reduce Transparency", increasedContrast: "Increase Contrast" };
const display = (value: string | boolean | undefined) => typeof value === "string" ? textSizeLabel(value) : value === undefined ? "Unknown" : value ? "On" : "Off";

// The panel can close and reopen while a command is in flight. One owner per device
// preserves the original settings and prevents a second restore overlapping the first.
type ComparisonState = { comparison?: Comparison; working?: boolean; notice?: string };
const comparisons = new Map<string, ComparisonState>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function DeviceSettings({ state }: { state: ViewerState }) {
  if (!state.session) return null;
  return <SettingsPane key={state.session.id} state={state} deviceId={state.session.device.id} sessionId={state.session.id} />;
}

function SettingsPane({ state, deviceId, sessionId }: { state: ViewerState; deviceId: string; sessionId: string }) {
  const { comparison, working, notice } = useSyncExternalStore(subscribe, () => comparisons.get(deviceId)) ?? {};
  function update(patch: ComparisonState) {
    const next = { ...comparisons.get(deviceId), ...patch };
    if (next.working || next.comparison || next.notice) comparisons.set(deviceId, next);
    else comparisons.delete(deviceId);
    listeners.forEach(listener => listener());
  }
  const disabled = !state.inputReady || state.busy || Boolean(working);
  const unknown = (key: keyof Settings) => comparison && comparison.original[key] === undefined;
  async function compare(action: "start" | "refresh" | "restore" | Settings) {
    if (disabled) return;
    update({ working: true, notice: undefined });
    async function apply(settings?: Settings) {
      const frame = screenResult(await connectedCall("device_settings", { settings, resolution: "full", screenshot: "always" }, { sessionId }));
      const actual = frame.capture.settings;
      if (!actual || !Object.keys(actual).length) throw new Error("The device did not report its settings.");
      const active = comparisons.get(deviceId)?.comparison;
      if (action === "start") update({ comparison: { original: actual, requested: {}, before: frame.image, after: frame.image } });
      else if (active) update({ comparison: { ...active, after: frame.image } });
      return actual;
    }
    try {
      if (action === "start" || action === "refresh") await apply();
      else if (comparison && action === "restore") {
        const skipped = await restoreComparison(comparison, apply);
        update({ comparison: undefined, notice: skipped.length ? `Kept changes made elsewhere to ${skipped.map(key => names[key]).join(", ")}.` : undefined });
      } else if (comparison && typeof action === "object") {
        // A command may have completed even if the viewer disconnects before the response.
        update({ comparison: { ...comparison, requested: { ...comparison.requested, ...action } } });
        const actual = await apply(action);
        if (Object.entries(action).some(([k, v]) => actual[k as keyof Settings] !== v)) update({ notice: "The device did not confirm the change." });
      }
    } catch (error) { update({ notice: error instanceof Error ? error.message : String(error) }); }
    finally { update({ working: false }); }
  }
  const change = (settings: Settings) => comparison ? compare(settings) : changeSettings(settings);
  const refresh = () => comparison ? compare("refresh") : changeSettings();
  const refreshedSession = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!state.inputReady || state.busy || refreshedSession.current === sessionId) return;
    refreshedSession.current = sessionId;
    if (!working) void refresh();
  }, [sessionId, state.inputReady, state.busy]);
  const differences = comparison && (Object.keys(comparison.original) as Array<keyof Settings>)
    .filter(key => state.settings[key] !== comparison.original[key])
    .map(key => `${names[key]} ${display(comparison.original[key])} → ${display(state.settings[key])}`);
  return <div className="settings-pane">
    <FieldGroup>
      <Field orientation="horizontal" data-disabled={disabled}>
        <FieldContent><FieldLabel>Appearance</FieldLabel></FieldContent>
        <ToggleGroup type="single" variant="outline" spacing={0} size="sm" value={state.settings.appearance ?? ""} disabled={disabled || unknown("appearance")} onValueChange={value => { if (value === "light" || value === "dark") void change({ appearance: value }); }} aria-label="Device appearance">
          <ToggleGroupItem value="light" id="appearance-light" aria-label="Light appearance"><Sun data-icon="inline-start" />Light</ToggleGroupItem>
          <ToggleGroupItem value="dark" id="appearance-dark" aria-label="Dark appearance"><Moon data-icon="inline-start" />Dark</ToggleGroupItem>
        </ToggleGroup>
      </Field>
      <Field data-disabled={disabled}>
        <FieldLabel htmlFor="text-size">Text size</FieldLabel>
        <Select value={state.settings.textSize ?? ""} disabled={disabled || unknown("textSize")} onOpenChange={setSettingsOpen} onValueChange={value => void change({ textSize: textSizeSchema.parse(value) })}>
          <SelectTrigger id="text-size" size="sm" className="w-full"><SelectValue placeholder="Not reported by the device" /></SelectTrigger>
          <SelectContent><SelectGroup>{textSizeSchema.options.map(value => <SelectItem value={value} key={value}>{textSizeLabel(value)}</SelectItem>)}</SelectGroup></SelectContent>
        </Select>
      </Field>
      {preferences.map(({ key, id, label }) => <Field key={key} orientation="horizontal" data-disabled={disabled || state.settings[key] === undefined}>
        <FieldContent><FieldLabel htmlFor={id}>{label}</FieldLabel>{state.session && state.settings[key] === undefined && <FieldDescription>Not reported by the device</FieldDescription>}</FieldContent>
        <Switch id={id} checked={state.settings[key] ?? false} disabled={disabled || unknown(key) || state.settings[key] === undefined} onCheckedChange={value => void change({ [key]: value })} />
      </Field>)}
    </FieldGroup>
    {comparison && <section aria-label="Appearance comparison" className="mt-4 space-y-2">
      <FramePair before={comparison.before} after={comparison.after} />
      <p role="status" className="text-xs text-muted-foreground">{differences?.join(" · ") || "No changes yet"}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={working} onClick={() => update({ comparison: undefined, notice: undefined })}>Keep changes</Button>
        <Button size="sm" disabled={disabled} onClick={() => void compare("restore")}>Restore</Button>
      </div>
    </section>}
    {notice && <p role="status" className="mt-2 text-xs">{notice}</p>}
    <div className="settings-footer">
      <Button variant="ghost" size="sm" disabled={disabled} onClick={() => void refresh()}>Refresh settings</Button>
      {!comparison && <Button variant="outline" size="sm" disabled={disabled} onClick={() => void compare("start")}>Compare</Button>}
      <Button id="open-settings" variant="ghost" size="sm" disabled={disabled} onClick={() => void performAction({ type: "openSettings" })}>Open Settings<ArrowUpRight data-icon="inline-end" /></Button>
    </div>
  </div>;
}
