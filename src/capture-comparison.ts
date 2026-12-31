import type { DeviceSettings } from "./shared.js";

export type Comparison = {
  original: DeviceSettings;
  requested: DeviceSettings;
  before: string;
  after: string;
};

/** Restore exactly the settings this comparison touched. Other changes may belong to a different viewer. */
export async function restoreComparison(
  { original, requested }: Pick<Comparison, "original" | "requested">,
  apply: (settings?: DeviceSettings) => Promise<DeviceSettings>,
) {
  const current = await apply();
  const restore: DeviceSettings = {};
  const keys = Object.keys(requested) as Array<keyof DeviceSettings>;
  for (const key of keys) {
    if (original[key] !== undefined && current[key] === requested[key] && current[key] !== original[key]) {
      Object.assign(restore, { [key]: original[key] });
    }
  }
  const result = Object.keys(restore).length ? await apply(restore) : current;
  if (keys.some(key => original[key] === undefined || result[key] === undefined || (key in restore && result[key] !== original[key]))) {
    throw new Error("Some settings could not be restored. Check their current values.");
  }
  return keys.filter(key => result[key] !== original[key]);
}
