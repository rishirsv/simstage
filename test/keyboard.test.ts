import assert from "node:assert/strict";
import test from "node:test";
import { bindKeyboard, runKeyboardCommand } from "../src/keyboard.js";
import { sendKeyboard } from "../src/keyboard-device.js";

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function viewer(send: Parameters<typeof bindKeyboard>[1]["send"]) {
  const errors: string[] = [];
  let focused = false;
  const field = Object.assign(new EventTarget(), {
    value: "",
    focus() { focused = true; },
    blur(this: EventTarget) {
      if (!focused) return;
      focused = false;
      this.dispatchEvent(new Event("blur"));
    },
  });
  let render: (() => void) | undefined;
  const defaultView = {
    setTimeout(callback: () => void) { render = callback; return 0; },
    clearTimeout() { render = undefined; },
  };
  const frame = Object.assign(new EventTarget(), { querySelector: () => field, ownerDocument: { defaultView } });
  let id = "first";
  const binding = bindKeyboard(frame as unknown as HTMLElement, {
    session: () => id, send, changed() {}, error(message) { errors.push(message); },
  });
  const focus = () => frame.dispatchEvent(new Event("focus"));
  focus();
  return {
    ...binding, errors, focus,
    get focused() { return focused; },
    draw() { const callback = render; render = undefined; callback?.(); },
    input(text: string) { if (focused) { field.value = text; field.dispatchEvent(new Event("input")); } },
    paste(text: string) { field.dispatchEvent(Object.assign(new Event("paste"), { clipboardData: { getData: () => text } })); },
    press(key: string, opts = {}) { return field.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key, ...opts })); },
    switch() { binding.cancel(); id = "second"; },
  };
}

test("rapid text, repeated editing and ordinary shortcuts preserve order across a slow response", async () => {
  const keys: string[] = [];
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const screen = viewer(async (_id, input) => {
    if (input.type === "text") keys.push(input.text);
    if (input.type === "key") for (let i = 0; i < (input.count ?? 1); i++) keys.push(input.key);
    await pause;
    return undefined;
  });
  try {
    screen.input("a");
    screen.draw();
    screen.input("é");
    screen.input("🙂");
    screen.press("ArrowLeft");
    screen.press("ArrowLeft", { repeat: true });
    screen.press("Delete");
    screen.input("x\ny");
    screen.press("z", { metaKey: true });
    assert.equal(screen.press("l", { metaKey: true }), true, "browser shortcut remains unconsumed");
    assert.deepEqual(keys, ["a"]);
    release();
    await settle();
    assert.equal(keys.join(""), "aé🙂ArrowLeftArrowLeftDeletex\nyUndo");
  } finally { screen.dispose(); }
});

test("a multiline paste finishes a typing burst before Escape releases focus", async () => {
  const entries: string[] = [];
  const screen = viewer(async (_id, input) => {
    if (input.type === "text") entries.push(input.text);
    return undefined;
  });
  try {
    screen.input("a");
    screen.paste("b\nc");
    await settle();
    screen.press("Escape");
    screen.draw();
    await settle();
    assert.equal(entries.join(""), "ab\nc");
    assert.deepEqual(screen.errors, []);
  } finally { screen.dispose(); }
});

test("a refused tap revokes focus even when the first keystroke arrives after the refusal", async () => {
  const entries: string[] = [];
  const screen = viewer(async (_id, input) => {
    if (input.type === "text") entries.push(input.text);
    return undefined;
  });
  try {
    screen.cancel();
    await screen.afterTap(Promise.resolve(false));
    assert.equal(screen.focused, false);
    screen.input("wrong field");
    screen.draw();
    screen.focus();
    screen.input("explicit focus");
    screen.draw();
    await settle();
    assert.deepEqual(entries, ["explicit focus"]);
  } finally { screen.dispose(); }
});

test("fast typing waits for its own tap and a cancelled tap cannot interrupt a newer selection", async () => {
  const entries: string[] = [];
  const screen = viewer(async (_id, input) => {
    if (input.type === "text") entries.push(input.text);
    return undefined;
  });
  try {
    screen.cancel();
    let refuse!: (ok: boolean) => void;
    const old = screen.afterTap(new Promise(resolve => { refuse = resolve; }));
    screen.input("discard");
    screen.cancel();
    let accept!: (ok: boolean) => void;
    const current = screen.afterTap(new Promise(resolve => { accept = resolve; }));
    screen.input("new");
    screen.draw();
    refuse(false);
    await old;
    assert.equal(screen.focused, true);
    assert.deepEqual(entries, []);
    accept(true);
    await current;
    await settle();
    assert.deepEqual(entries, ["new"]);
  } finally { screen.dispose(); }
});

test("a session change cancels queued typing without losing new input to the earlier completion", async () => {
  const requests: string[] = [];
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  let firstSignal: AbortSignal | undefined;
  const screen = viewer(async (id, input, _active, signal) => {
    if (input.type === "text") requests.push(id + "-" + input.text);
    if (id === "first") {
      firstSignal = signal;
      await pause;
      signal.throwIfAborted();
    }
    return undefined;
  });
  try {
    screen.input("a");
    screen.draw();
    screen.input("stale");
    screen.switch();
    assert.equal(firstSignal?.aborted, true);
    screen.focus();
    screen.input("b");
    screen.draw();
    release();
    await settle();
    assert.deepEqual(requests, ["first-a", "second-b"]);
    assert.equal(screen.errors.length, 1);
    assert.match(screen.errors[0]!, /may have reached/);
  } finally { screen.dispose(); }
});

test("clipboard access needs an explicit command, reports denial and cannot cross devices", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let requests = 0;
  let reads = 0;
  const screen = viewer(async () => { requests++; return undefined; });
  try {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async readText() { reads++; if (reads === 1) throw new Error("denied"); return "private test data"; },
    } });
    assert.equal(reads, 0);
    runKeyboardCommand("pasteMac");
    await settle();
    assert.match(screen.errors.join(" "), /clipboard unavailable/);
    runKeyboardCommand("sendClipboard");
    screen.switch();
    await settle();
    assert.equal(reads, 2);
    assert.equal(requests, 0);
  } finally {
    screen.dispose();
    if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

test("basic edits still work without live video and an uncertain key press is never retried", async () => {
  const text: string[] = [];
  const sendText = async (value: string) => text.push(value);
  const offline = () => undefined;
  await sendKeyboard("sim", { type: "key", key: "Backspace", count: 2 }, sendText, offline);
  await sendKeyboard("sim", { type: "key", key: "Tab" }, sendText, offline);
  await sendKeyboard("sim", { type: "key", key: "Enter" }, sendText, offline);
  await assert.rejects(sendKeyboard("sim", { type: "key", key: "Backspace" }, sendText, async () => { throw new Error("timed out"); }), /timed out/);
  await assert.rejects(sendKeyboard("sim", { type: "key", key: "Copy" }, sendText, () => undefined), /live simulator input/);
  assert.equal(text.join(""), "\b\b\t\n");
});
