import { execFile } from "node:child_process";
import { isRepeatableKey, keyboardTextLimit, type KeyboardInput, type KeyboardKey } from "./keyboard-schema.js";

// USB keyboard page 7. Command chords affect the simulator's selection and
// pasteboard only. Exchanging text with the Mac is a separate, explicit action.
const Shift = 2, Option = 4, Command = 8;
const codes: Record<KeyboardKey["key"], [number, number?]> = {
  Enter: [40], Backspace: [42], Tab: [43], Delete: [76],
  ArrowRight: [79], ArrowLeft: [80], ArrowDown: [81], ArrowUp: [82],
  SelectAll: [4, Command], Undo: [29, Command], Redo: [29, Command | Shift],
  Cut: [27, Command], Copy: [6, Command], Paste: [25, Command],
};

function simulatorClipboard(id: string, text?: string): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const writing = text !== undefined;
    const fail = () => reject(new Error(writing ? "Could not update the simulator clipboard." : "Could not read plain text from the simulator clipboard."));
    const child = execFile("/usr/bin/xcrun", ["simctl", writing ? "pbcopy" : "pbpaste", id],
      { timeout: 5000, maxBuffer: 65536, encoding: "utf8" }, (error, value) => {
        if (error) return fail();
        if (writing) return resolve(undefined);
        if (!value || value.includes("\0")) return fail();
        if (value.length > keyboardTextLimit) return reject(new Error("The simulator clipboard exceeds 10,000 characters."));
        resolve(value);
      });
    // Keep transferred text out of command lines, logs and temporary files.
    child.stdin?.on("error", fail).end(text);
  });
}

/** Called inside the simulator's serialized operation after secure-field validation. */
export async function sendKeyboard(
  id: string,
  input: KeyboardInput,
  sendText: (text: string) => Promise<unknown>,
  sendKey: (usage: number, modifiers: number) => Promise<void> | undefined,
): Promise<string | undefined> {
  if (input.type === "getClipboard") return simulatorClipboard(id);
  if (input.type === "sendClipboard") return simulatorClipboard(id, input.text);
  if (input.type === "text") {
    await sendText(input.text);
    return;
  }
  const [code, shortcut] = codes[input.key];
  const navigation = isRepeatableKey(input.key);
  const modifiers = shortcut ?? ((input.shift ? Shift : 0) | (navigation && input.alt ? Option : 0) | (navigation && input.meta ? Command : 0));
  const count = navigation ? input.count ?? 1 : 1;
  for (let i = 0; i < count; i++) {
    const pending = sendKey(code, modifiers);
    if (!pending) {
      // A missing live helper means no event was sent. Never retry a rejected press.
      const literal = input.key === "Enter" ? "\n" : input.key === "Tab" ? "\t" : input.key === "Backspace" ? "\b" : undefined;
      if (!literal || modifiers) throw new Error("This shortcut needs live simulator input. Reconnect live input and try again.");
      await sendText(literal.repeat(count - i));
      return;
    }
    await pending;
  }
}
