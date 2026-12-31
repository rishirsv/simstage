import { z } from "zod";

export const controlNames = ["keyboard", "mute", "slow", "statusBar"] as const;
export type Control = typeof controlNames[number];
export type ControlState = { enabled: boolean; locked?: string };
export const controlLabels: Record<Control, string> = {
  keyboard: "On-screen keyboard", mute: "Mute sound", slow: "Slow animations", statusBar: "9:41 status bar",
};

export const testURL = z.string().trim().refine(value => {
  try {
    const link = new URL(value);
    return !link.username && !link.password && !/[\x00-\x1f\x7f]/.test(value) && !/^(javascript|data|file|blob|about):$/.test(link.protocol);
  } catch { return false; }
}, "Enter a web or app URL without a username or password.");

export const importName = z.string().refine(name => !!name && !/^[.]|[/\\:\x00-\x1f\x7f]/.test(name), "Choose a visible file with a plain name.");

// 60 KiB encoded leaves room for JSON and the file name in a 64 KiB preview request.
export const fileChunkBytes = 45 * 1024;
export const deviceOperationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("apps") }),
  z.object({ type: z.literal("displays") }),
  z.object({ type: z.literal("controls") }),
  z.object({ type: z.literal("set"), control: z.enum(controlNames), enabled: z.boolean() }),
  z.object({ type: z.literal("restore") }),
  z.object({ type: z.literal("openURL"), url: testURL }),
  z.object({ type: z.literal("install") }),
  z.object({
    type: z.literal("import"), transfer: z.uuid(),
    name: importName,
    size: z.int().nonnegative(), offset: z.int().nonnegative(), data: z.base64().max(fileChunkBytes / 3 * 4),
  }),
  z.object({ type: z.literal("cancel"), transfer: z.uuid() }),
]);
export type DeviceOperation = z.infer<typeof deviceOperationSchema>;
export type InstalledApp = { id: string; name: string; user: boolean };
export type DeviceOperationResult = {
  apps?: InstalledApp[];
  displays?: { x: number; y: number; width: number; height: number; pixelsPerPoint: number }[];
  controls?: Partial<Record<Control, ControlState>>;
  changed?: boolean;
  message?: string;
  warning?: string;
  received?: number;
};

export function importDestination(name: string) {
  if (/\.app$/i.test(name)) return "Install app";
  if (/\.ipa$/i.test(name)) return "Device build";
  return /\.(heic|heif|png|jpg|jpeg|gif|tiff?|bmp|webp|mov|mp4|m4v)$/i.test(name) ? "Photos" : "Files";
}
