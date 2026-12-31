import { isRepeatableKey, keyboardBatchSize, keyboardTextLimit, type KeyboardInput, type KeyboardKey } from "./keyboard-schema.js";

type Command = KeyboardKey["key"] | "sendClipboard" | "getClipboard" | "pasteMac";
export const keyboardCommands: ReadonlyArray<{ id: Command; label: string; shortcut?: string }> = [
  { id: "Undo", label: "Undo", shortcut: "⌘Z" },
  { id: "Redo", label: "Redo", shortcut: "⇧⌘Z" },
  { id: "Cut", label: "Cut", shortcut: "⌘X" },
  { id: "Copy", label: "Copy", shortcut: "⌘C" },
  { id: "Paste", label: "Paste from simulator" },
  { id: "pasteMac", label: "Paste from Mac", shortcut: "⌘V" },
  { id: "Delete", label: "Delete" },
  { id: "SelectAll", label: "Select all", shortcut: "⌘A" },
  { id: "sendClipboard", label: "Send clipboard to simulator" },
  { id: "getClipboard", label: "Copy simulator clipboard to Mac" },
];

interface KeyboardOptions {
  session: () => string | undefined;
  send: (sessionId: string, input: KeyboardInput, active: () => boolean, signal: AbortSignal) => Promise<string | undefined>;
  changed: () => void;
  error: (message: string) => void;
}

let menu: ((command: Command) => void) | undefined;
export function runKeyboardCommand(command: Command) { menu?.(command); }

function keyPress(event: KeyboardEvent): KeyboardKey | undefined {
  const { key, shiftKey: shift, altKey: alt, metaKey: meta, ctrlKey: ctrl } = event;
  if (key === "Backspace" || key === "Delete" || key === "ArrowUp" || key === "ArrowDown" || key === "ArrowLeft" || key === "ArrowRight") {
    return { type: "key", key, shift, alt: alt || ctrl, meta };
  }
  if (alt) return;
  if (!meta && !ctrl) {
    if (key === "Tab" || key === "Enter") return { type: "key", key, shift };
    if (key === "Home" || key === "End") return { type: "key", key: key === "Home" ? "ArrowLeft" : "ArrowRight", meta: true, shift };
    return;
  }
  // The browser's paste event gives us just the text the user chose to paste.
  const letter = key.toLowerCase();
  if (letter === "z") return { type: "key", key: shift ? "Redo" : "Undo" };
  if (shift) return;
  if (letter === "y" && ctrl && !meta) return { type: "key", key: "Redo" };
  if (letter === "a") return { type: "key", key: "SelectAll" };
  if (letter === "c") return { type: "key", key: "Copy" };
  if (letter === "x") return { type: "key", key: "Cut" };
}

/** Coalesce adjacent typing while a secure-field check is in flight. Preserve edit order. */
function merge(previous: KeyboardInput | undefined, input: KeyboardInput) {
  if (previous?.type === "text" && input.type === "text" && previous.text.length + input.text.length <= keyboardTextLimit) {
    previous.text += input.text;
    return true;
  }
  if (previous?.type === "key" && input.type === "key" && previous.key === input.key
    && isRepeatableKey(input.key)
    && previous.alt === input.alt && previous.meta === input.meta && previous.shift === input.shift && (previous.count ?? 1) < keyboardBatchSize) {
    previous.count = (previous.count ?? 1) + 1;
    return true;
  }
  return false;
}

/** The local textarea exists solely to receive browser text and composition events. */
export function bindKeyboard(frame: HTMLElement, options: KeyboardOptions) {
  const field = frame.querySelector?.<HTMLTextAreaElement>(".screen-keyboard");
  if (!field) return { dispose() {}, cancel() {}, afterTap() {} };
  const listeners = new AbortController();
  const signal = listeners.signal;
  const view = frame.ownerDocument.defaultView!;
  let scheduled: number | undefined;
  let generation = 0;
  let pending: "tap" | { controller: AbortController; mutating: boolean } | undefined;
  let composing = false;
  const queue: KeyboardInput[] = [];

  function clearBatchTimer() {
    if (scheduled !== undefined) view.clearTimeout(scheduled);
    scheduled = undefined;
  }
  function reset() {
    generation++;
    clearBatchTimer();
    const request = pending === "tap" ? undefined : pending;
    pending = undefined;
    request?.controller.abort();
    if (request?.mutating) options.error("Keyboard input stopped. The last action may have reached the simulator. Check before continuing.");
    else if (queue.length) options.error("Typing stopped when the target changed. Check the text before continuing.");
    queue.length = 0;
    composing = false;
    field!.value = "";
  }
  function cancel() {
    reset();
    field!.blur();
  }

  async function send(id: string, epoch: number) {
    const request = { controller: new AbortController(), mutating: false };
    pending = request;
    const active = () => generation === epoch && options.session() === id;
    try {
      while (queue.length && active()) {
        const input = queue.shift()!;
        request.mutating = input.type !== "getClipboard";
        const value = await options.send(id, input, active, request.controller.signal);
        request.mutating = false;
        if (!active()) return;
        if (input.type === "getClipboard") {
          if (!value) throw new Error("The simulator clipboard contains no text.");
          try { await navigator.clipboard.writeText(value); }
          catch { throw new Error("Could not write to the Mac clipboard. Check clipboard access."); }
        } else if (input.type !== "sendClipboard") options.changed();
      }
    } catch (error) {
      if (active()) options.error(error instanceof Error ? error.message : "Keyboard input failed.");
    } finally {
      if (generation === epoch) {
        pending = undefined;
        queue.length = 0;
      }
    }
  }

  function submit(input: KeyboardInput, typing = false) {
    const id = options.session();
    if (!id) return;
    if ("text" in input && (!input.text || input.text.length > keyboardTextLimit)) {
      options.error("Use between 1 and 10,000 characters of plain text.");
      return;
    }
    if (!merge(queue.at(-1), input)) queue.push(input);
    if (pending) return;
    // Paste, IME commits and editing keys end a typing burst immediately.
    if (!typing) {
      clearBatchTimer();
      void send(id, generation);
      return;
    }
    if (scheduled !== undefined) return;
    // Batch one 60 Hz frame from the first character, even after an idle period.
    scheduled = view.setTimeout(() => {
      scheduled = undefined;
      void send(id, generation);
    }, 1000 / 60);
  }

  const command = async (action: Command) => {
    const id = options.session(), epoch = generation;
    if (!id) return;
    if (action === "pasteMac" || action === "sendClipboard") {
      try {
        const text = await navigator.clipboard.readText();
        if (generation === epoch && options.session() === id) submit({ type: action === "pasteMac" ? "text" : "sendClipboard", text });
      } catch {
        if (generation === epoch && options.session() === id) options.error(action === "pasteMac"
          ? "Mac clipboard unavailable. Focus the screen and press ⌘V to paste."
          : "Mac clipboard unavailable. Allow clipboard access to send text to the simulator.");
      }
    } else if (action === "getClipboard") {
      if (!navigator.clipboard?.writeText) options.error("This viewer cannot write to the Mac clipboard.");
      else submit({ type: "getClipboard" });
    } else submit({ type: "key", key: action });
  };
  menu = command;

  // Receive immediate typing and IME events locally. Only the tap that owns
  // this focus can authorize delivery, even when no key arrives until later.
  async function afterTap(delivery: Promise<boolean>) {
    const id = options.session(), epoch = generation;
    if (!id) return;
    pending = "tap";
    field!.focus({ preventScroll: true });
    let accepted: boolean;
    try { accepted = await delivery; }
    catch (error) {
      if (epoch !== generation) return;
      cancel();
      options.error(error instanceof Error ? error.message : "The tap failed. Tap the field again.");
      return;
    }
    if (epoch !== generation) return;
    if (!accepted || options.session() !== id) { cancel(); return; }
    pending = undefined;
    if (queue.length) void send(id, epoch);
  }

  frame.addEventListener("focus", () => {
    if (options.session()) field.focus({ preventScroll: true });
  }, { signal });
  field.addEventListener("blur", reset, { signal });
  field.addEventListener("keydown", event => {
    if (event.defaultPrevented || !options.session() || composing || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    const stroke = keyPress(event);
    if (!stroke) return;
    event.preventDefault();
    event.stopPropagation();
    submit(stroke);
  }, { signal });
  field.addEventListener("paste", event => {
    if (event.defaultPrevented || !options.session()) return;
    event.preventDefault();
    event.stopPropagation();
    const text = event.clipboardData?.getData("text/plain");
    if (text) submit({ type: "text", text });
    else options.error("Paste plain text from the Mac clipboard.");
  }, { signal });
  field.addEventListener("compositionstart", () => { composing = true; }, { signal });
  field.addEventListener("compositionend", event => {
    if (!composing) return;
    composing = false;
    field.value = "";
    if (!event.data) return;
    submit({ type: "text", text: event.data });
  }, { signal });
  field.addEventListener("input", event => {
    if (composing || (event as InputEvent).isComposing) return;
    const text = field.value;
    field.value = "";
    // The compositionend handler already submitted the committed text.
    if (text && (event as InputEvent).inputType !== "insertFromComposition") submit({ type: "text", text }, true);
  }, { signal });

  return { cancel, afterTap, dispose() {
    listeners.abort();
    cancel();
    if (menu === command) menu = undefined;
  } };
}
