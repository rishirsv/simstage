import { z } from "zod";

// Match existing device_action text and device_input event batch sizes.
export const keyboardTextLimit = 10_000;
export const keyboardBatchSize = 64;
export const isRepeatableKey = (key: string) => key.startsWith("Arrow") || key === "Backspace" || key === "Delete";
const text = z.string().min(1).max(keyboardTextLimit);

/** Viewer only. Accept editing operations, never arbitrary host or HID events. */
export const keyboardInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text }),
  z.object({
    type: z.literal("key"),
    key: z.enum(["Enter", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "SelectAll", "Undo", "Redo", "Copy", "Cut", "Paste"]),
    shift: z.boolean().optional(), alt: z.boolean().optional(), meta: z.boolean().optional(),
    count: z.number().int().min(1).max(keyboardBatchSize).optional(),
  }).refine(input => isRepeatableKey(input.key) || (
    !input.alt && !input.meta && (input.count ?? 1) === 1 && (!input.shift || input.key === "Tab" || input.key === "Enter")
  ), "Unsupported simulator key combination."),
  z.object({ type: z.literal("sendClipboard"), text }),
  z.object({ type: z.literal("getClipboard") }),
]);

export type KeyboardInput = z.infer<typeof keyboardInputSchema>;
export type KeyboardKey = Extract<KeyboardInput, { type: "key" }>;
