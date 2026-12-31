// Node 24+, Playwright Chromium. Start a dedicated preview, use simulator_create
// and device_connect on that preview, then run scripts/install-probe.sh UUID URL.
// This test never connects or deletes a device. Use --only pause,zoom to select checks.
// node scripts/check-viewer.mjs --url http://127.0.0.1:PORT --device UUID [--relay]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { probeDevice } from "./probe-device.mjs";
import { summarizeHierarchy } from "../src/elements.ts";

const { values: { url, device, relay, only } } = parseArgs({ options: {
  url: { type: "string" }, device: { type: "string" }, relay: { type: "boolean" }, only: { type: "string" },
} });
const bundleId = "dev.simstage.Probe";

async function tool(name, args) {
  const response = await fetch(url + "/api/tool", {
    method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
    body: JSON.stringify({ name, arguments: args }), signal: AbortSignal.timeout(35_000),
  });
  assert(response.ok, name + " failed with HTTP " + response.status);
  const result = await response.json();
  if (result.isError) throw new Error(name + " failed: " + result.content[0].text);
  const data = result._meta["sim-stage/data"];
  const hierarchy = result._meta["sim-stage/hierarchy"];
  if (hierarchy) data.elements = summarizeHierarchy(hierarchy, data.coordinateSpace).elements;
  return data;
}

const { device: selected, sessionId } = await probeDevice(url, device);
const capture = () => tool("simulator_get_state", { sessionId, screenshot: "never" });
const action = action => tool("device_action", { sessionId, action, screenshot: "never" });
const settings = settings => tool("device_settings", { sessionId, settings, screenshot: "never" });
const item = (screen, id) => screen.elements?.find(e => e.identifier === id);
async function observe(label, predicate) {
  const start = Date.now();
  let screen;
  do {
    screen = await capture();
    if (screen.bundleId === bundleId && predicate(screen)) return screen;
    await wait(150);
  } while (Date.now() - start < 10_000);
  throw new Error("Probe did not show " + label + ". " + (item(screen, "probe.status")?.label ?? "Check the foreground app."));
}

const initial = await capture();
assert(initial.bundleId === bundleId && initial.coordinateSpace.height > initial.coordinateSpace.width &&
  item(initial, "probe.animate")?.label === "Animate", "Launch the idle Probe app in portrait on the test device first");
const browser = await chromium.launch({ channel: "chromium" });
const portrait = { width: 480, height: 790 };
const page = await browser.newPage({ viewport: portrait, deviceScaleFactor: 2 });
page.setDefaultTimeout(12_000);
const mouse = page.mouse, keyboard = page.keyboard;
const byId = id => page.locator("#" + id);
const button = name => page.getByRole("button", { name, exact: true });
const ready = () => page.waitForSelector('#screen-frame[data-live-input="true"]');
const frame = byId("screen-frame");
const calls = [], errors = [];
let fault;
let rotationReply;
page.on("pageerror", err => errors.push(err.message));
await page.route("**/api/tool", async route => {
  const { name, arguments: args } = route.request().postDataJSON();
  if ((args.sessionId && args.sessionId !== sessionId) || (args.deviceId && args.deviceId !== device) || name === "device_connect") {
    errors.push("Refused a changed viewer session");
    return route.abort();
  }
  if (["device_input", "device_keyboard", "device_action"].includes(name)) calls.push({ name, ...args });
  if (rotationReply && name === "device_action" && args.action.orientation === "landscapeLeft") {
    const reply = rotationReply;
    const response = await route.fetch();
    await reply.promise;
    return route.fulfill({ response });
  }
  if (fault && name === "device_input") {
    const trigger = fault;
    fault = undefined;
    return trigger(route);
  }
  return route.continue();
});

async function choose(id) {
  if (!await byId(id).isVisible()) await byId("more").click();
  await byId(id).click();
}
async function download(trigger) {
  const [saved] = await Promise.all([page.waitForEvent("download"), trigger()]);
  return Buffer.concat(await Array.fromAsync(await saved.createReadStream()));
}
async function at(x, y) {
  const rect = await frame.boundingBox();
  const p = [rect.x + x * rect.width, rect.y + y * rect.height];
  assert(await page.evaluate(p => !!document.elementFromPoint(...p)?.closest("#screen-frame"), p), "Device target is obscured");
  return p;
}
async function center(screen, id) {
  const { point } = item(screen, id);
  return at(point.x / screen.coordinateSpace.width, point.y / screen.coordinateSpace.height);
}
const taps = screen => Number(item(screen, "probe.tile")?.value);
async function tapOnce() {
  const before = await capture();
  const expected = taps(before) + 1;
  await mouse.click(...await center(before, "probe.tile"));
  return observe("exactly one more tap", s => taps(s) === expected && /· Tap$/.test(item(s, "probe.status")?.label));
}
const passed = [];
async function check(name, run) {
  if (only && !only.split(",").includes(name)) return;
  const start = Date.now();
  console.log("Checking " + name);
  await run();
  assert.deepEqual(errors, []);
  passed.push(name);
  console.log("PASS " + name + " (" + (Date.now() - start) + " ms)");
}

try {
  await page.goto(url + (relay ? "/?transport=mcp" : "/"));
  await ready();
  await check("pause", async () => {
    await tapOnce();
    await byId("live").click();
    await page.waitForSelector('#screen-frame[data-input-ready="false"]');
    const pixels = () => page.locator("#screen-video:visible").evaluate(canvas => canvas.toDataURL());
    const frozen = await pixels();
    try {
      const home = await tool("simulator_press_key", { sessionId, key: "Home", screenshot: "never" });
      assert.equal(home.bundleId, "com.apple.springboard");
      const mark = calls.length;
      await mouse.click(...await at(.5, .3));
      await mouse.wheel(0, 240);
      await keyboard.type("ignore");
      await wait(300);
      assert.equal(calls.length, mark, "Paused viewer sent input");
      assert(frozen === await pixels(), "Paused frame changed during external input");
      await byId("live").click();
      await ready();
      assert(frozen !== await pixels(), "Resume exposed stale pixels");
      assert.equal((await capture()).bundleId, home.bundleId);
    } finally {
      if ((await capture()).bundleId === "com.apple.springboard") await action({ type: "launchApp", bundleId });
    }
    await observe("tap pad", s => item(s, "probe.tile"));
  });

  await check("overlays", async () => {
    await choose("agent-view");
    await page.locator(".agent-box").first().waitFor();
    const screen = await capture();
    await mouse.move(...await center(screen, "probe.tile"));
    await mouse.down();
    try {
      await page.locator(".agent-box").first().waitFor({ state: "hidden", timeout: 500 });
      await observe("human contact during read-only capture", s => taps(s) === taps(screen) + 1 && /Down/.test(item(s, "probe.status")?.label));
      await assert.rejects(tool("simulator_click", {
        sessionId, target: { identifier: "probe.tile" }, screenshot: "never",
      }), /interrupt|gesture|busy|touch|input|control/i);
    } finally { await mouse.up(); }
    await page.locator(".agent-box").first().waitFor();
    await choose("agent-view");
    await assert.rejects(tool("simulator_click", {
      sessionId, snapshot: screen.snapshot, target: item(screen, "probe.tile").ref, screenshot: "never",
    }), /stale/i);
    await tapOnce();
  });

  await check("interrupt", async () => {
    const before = await capture();
    const [x, y] = await center(before, "probe.tile");
    await mouse.move(x, y);
    await mouse.down();
    try {
      await mouse.move(x + 25, y);
      await observe("drag", s => /Drag/.test(item(s, "probe.status")?.label));
      await frame.evaluate(el => el.addEventListener("pointermove", e => el.releasePointerCapture(e.pointerId), { once: true }));
      await mouse.move(x + 60, y, { steps: 2 });
      await byId("gesture-mark").waitFor({ state: "hidden" });
    } finally { await mouse.up(); }
    assert.equal(taps(await capture()), taps(before) + 1);
    await tapOnce();
  });

  await check("zoom", async () => {
    const fit = await frame.boundingBox();
    await byId("zoom").click();
    await byId("zoom-in").click();
    await keyboard.press("Escape");
    await page.waitForSelector('#screen-frame[data-zoomed="true"]');
    assert((await frame.boundingBox()).width > fit.width);
    await ready();
    await tapOnce();
    const mark = calls.length;
    const [x, y] = await at(.5, .5);
    const top = (await frame.boundingBox()).y;
    await mouse.move(x, y);
    await mouse.down({ button: "middle" });
    await mouse.move(x, y + 50, { steps: 6 });
    await mouse.up({ button: "middle" });
    assert((await frame.boundingBox()).y > top, "Panning did not move the zoomed image");
    assert.equal(calls.length, mark, "Panning sent a device gesture");
    await byId("zoom").click();
    await byId("actual").click();
    const actual = await frame.boundingBox();
    assert(Math.abs(actual.width - initial.coordinateSpace.width) < 1 && Math.abs(actual.height - initial.coordinateSpace.height) < 1,
      "Actual size does not show one CSS pixel per logical point");
    await byId("zoom").click();
    await byId("fit").click();
    await page.waitForSelector('#screen-frame[data-zoomed="false"]');
    await ready();
    await tapOnce();
  });

  await check("rotation", async () => {
    // Keep the first reply in flight while the video rotates and a human
    // touches the new frame. A stale reply must not reverse the next command.
    rotationReply = Promise.withResolvers();
    try {
      await byId("rotate").click();
      await page.waitForSelector('#screen-frame[data-orientation="landscape"][data-live-input="true"]');
      await observe("landscape", s => s.coordinateSpace.width > s.coordinateSpace.height);
      await tapOnce();
      rotationReply.resolve();
      rotationReply = undefined;
      await byId("rotate").click();
      await page.waitForSelector('#screen-frame[data-orientation="portrait"][data-live-input="true"]');
      await observe("portrait", s => s.coordinateSpace.height > s.coordinateSpace.width);
    } finally {
      rotationReply?.resolve();
      rotationReply = undefined;
      const current = await capture();
      if (current.coordinateSpace.width > current.coordinateSpace.height) await action({ type: "orientation", orientation: "portrait" });
    }
  });

  await check("layout", async () => {
    await choose("show-elements");
    const mark = calls.length;
    await byId("tree-search").fill("probe.tile");
    await page.locator("[data-element-ref]").first().waitFor();
    assert.equal(calls.length, mark, "Inspector typing leaked to iOS");
    for (const width of [320, 360, 390, 480, 680, 760, 900, 1100]) {
      await page.setViewportSize({ width, height: width < 400 ? 640 : 790 });
      await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
      for (const id of ["device-switcher", "home", "more", "screen-frame", "tree-search"]) {
        const box = await byId(id).boundingBox();
        assert(box && box.width > 0 && box.x >= -1 && box.x + box.width <= width + 1, id + " clips at " + width);
      }
    }
    await button("Close panel").click();
    await page.setViewportSize(portrait);
    await ready();
  });

  await check("gestures", async () => {
    const screen = await capture();
    const slider = item(screen, "probe.slider");
    const ratio = parseFloat(slider.value) / 100;
    const [x, y] = await at((slider.frame.x + ratio * slider.frame.width) / screen.coordinateSpace.width, slider.point.y / screen.coordinateSpace.height);
    await mouse.move(x, y);
    await mouse.down();
    await mouse.move(x + (await frame.boundingBox()).width * (ratio > .5 ? -.22 : .22), y, { steps: 12 });
    await mouse.up();
    const list = await observe("slider movement", s => Math.abs(parseFloat(item(s, "probe.slider")?.value) - parseFloat(slider.value)) > 10);
    const firstRow = s => Math.min(...s.elements.flatMap(e => /^Row \d+$/.test(e.label) ? [Number(e.label.slice(4))] : []));
    const before = firstRow(list);
    assert(Number.isFinite(before), "Probe table rows are missing");

    // Find a visible strip after any earlier scrolling, including a repeated run.
    const pages = s => s.elements.filter(e => e.identifier === "probe.page");
    const { width, height } = list.coordinateSpace;
    const distance = e => Math.abs(e.point.y - height * .78);
    const pageTarget = pages(list).sort((a, b) => distance(a) - distance(b))[0];
    assert(pageTarget && ["Page 1", "Page 2"].includes(pageTarget.label), "Probe horizontal pages are missing");
    const point = pageTarget.point;
    const next = pageTarget.label === "Page 1" ? "Page 2" : "Page 1";
    await mouse.move(...await at(point.x / width, point.y / height));
    // Chromium's input protocol reports wheel deltas in physical pixels.
    // Travel one page, including UIKit's initial pan-recognition distance.
    const pagePixels = pageTarget.frame.width / width * (await frame.boundingBox()).width * await page.evaluate(() => devicePixelRatio);
    await mouse.wheel(next === "Page 2" ? pagePixels : -pagePixels, 0);
    const changed = await observe(next + " in the same row", s => pages(s).some(e =>
      e.label === next && Math.hypot(e.point.x - point.x, e.point.y - point.y) < 2));
    assert.equal(firstRow(changed), before, "Horizontal wheel moved the vertical list");

    const down = before === 1;
    await mouse.move(...await at(.5, .78));
    await mouse.wheel(0, down ? 420 : -420);
    await observe(down ? "lower rows" : "higher rows", s => Number.isFinite(firstRow(s)) && (down ? firstRow(s) > before : firstRow(s) < before));
    assert.deepEqual(await page.evaluate(() => [scrollX, scrollY]), [0, 0], "Wheel scrolled the viewer");
    await mouse.move(...await at(.62, .26));
    await keyboard.down("Alt");
    try {
      await mouse.down();
      await mouse.move(...await at(.78, .30), { steps: 12 });
    } finally { await mouse.up(); await keyboard.up("Alt"); }
    await observe("two contacts", s => /2 touches/i.test(item(s, "probe.status")?.label));
  });

  await check("steps", async () => {
    const animate = () => tool("simulator_click", { sessionId, target: { identifier: "probe.animate" }, screenshot: "never" });
    const label = screen => item(screen, "probe.animate")?.label;
    await choose("steps");
    await button("Start steps").click();
    await page.waitForSelector('#screen-frame[data-targets-ready="true"]');
    await mouse.click(...await center(await capture(), "probe.animate"));
    try {
      await observe("animation started", s => label(s) === "Stop");
      await byId("review-steps").click();
      await button("Replay").click();
      await page.getByText(/Replay stopped/).waitFor();
      assert.equal(label(await capture()), "Stop", "Replayed against a changed control");
      await animate();
      await button("Replay").click();
      await page.getByText("Verified 1 of 1.").waitFor();
      assert.equal(label(await capture()), "Stop");
      const { steps } = JSON.parse(await download(() => button("Export steps").click()));
      assert.equal(steps.length, 1);
      assert.equal(steps[0].target.identifier, "probe.animate");
      assert.equal(steps[0].images.length, 2);
      assert(steps[0].images.every(image => image.startsWith("data:image/")));
      await button("Discard").click();
    } finally {
      if (label(await capture()) === "Stop") await animate();
    }
  });

  await check("keyboard", async () => {
    await mouse.click(...await center(await capture(), "probe.text"));
    await page.waitForSelector("#screen-frame :focus", { state: "attached" });
    await keyboard.press("Meta+a");
    const typed = text => observe("text " + text, s => item(s, "probe.text")?.value === text);
    await keyboard.type("cameraQ");
    await keyboard.press("Backspace");
    await typed("camera");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
    await cdp.send("Input.insertText", { text: "é" });
    await typed("cameraé");
    await keyboard.insertText("🐬");
    await typed("cameraé🐬");
    await keyboard.press("Meta+a");
    await page.evaluate(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "sample");
      document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    await typed("sample");
    await keyboard.press("Meta+a");
    await keyboard.press("Backspace");
    await observe("cleared text", s => {
      const field = item(s, "probe.text");
      return field && (!field.value || field.value === field.placeholder);
    });
    await keyboard.press("Enter");
    await observe("Return dismissed the keyboard", s => item(s, "probe.text") && !item(s, "probe.text").focused);
    await keyboard.press("Escape");
    assert(!await page.locator("#screen-frame :focus").count(), "Escape did not release focus");
  });

  await check("capture", async () => {
    // Xcode's combined screenshot and hierarchy may be just logical pixels.
    const temp = await mkdtemp(join(tmpdir(), "sim-stage-screenshot-"));
    const file = join(temp, "screen.png");
    let full;
    try {
      execFileSync("xcrun", ["simctl", "io", device, "screenshot", "--type=png", file], { timeout: 15_000 });
      full = await readFile(file);
    } finally {
      await unlink(file).catch(e=>{ if (e.code !== "ENOENT") throw e; });
      await rmdir(temp);
    }
    assert.equal(full.toString("hex", 0, 8), "89504e470d0a1a0a");
    const data = await download(() => choose("screenshot"));
    assert.equal(data.toString("hex", 0, 8), "89504e470d0a1a0a");
    assert.equal(data.readUInt32BE(16), full.readUInt32BE(16));
    assert.equal(data.readUInt32BE(20), full.readUInt32BE(20));
    assert.equal((await tool("sim_stage_status", {})).sessions.find(s=>s.id===sessionId).accessibilityEnabled,
      initial.session.accessibilityEnabled, "Saving a PNG changed the Elements preference");
    await choose("record");
    await tapOnce();
    await byId("stop-recording").click();
    const video = page.locator("dialog video");
    await video.waitFor();
    await video.evaluate(async element => { element.muted = true; await element.play(); });
    await page.waitForFunction(() => document.querySelector("dialog video")?.currentTime > 0);
    const movie = await download(() => button("Save video").click());
    assert(movie.toString("hex", 0, 4) === "1a45dfa3" || movie.toString("ascii", 4, 8) === "ftyp", "Expected a WebM or MP4");
  });

  await check("appearance", async () => {
    const original = (await settings()).settings.appearance;
    assert(["dark", "light"].includes(original), "Original appearance was not reported");
    const next = original === "light" ? "dark" : "light";
    await choose("show-appearance");
    await button("Compare").click();
    await page.locator('img[alt="Before"]').waitFor();
    try {
      await byId("appearance-" + next).click();
      await page.locator('section[aria-label="Appearance comparison"] [role="status"]').filter({ hasText: /Appearance.*→/ }).waitFor();
      assert.equal((await settings()).settings.appearance, next);
      await button("Restore").click();
      await page.locator('img[alt="Before"]').waitFor({ state: "hidden" });
      assert.equal((await settings()).settings.appearance, original);
    } finally {
      if ((await settings()).settings.appearance === next) await settings({ appearance: original });
    }
    await button("Close panel").click();
  });

  await check("queue", async () => {
    // Hold the first reply after delivery; then exercise the original 67-event backlog.
    const mark = calls.length;
    const delayed = Promise.withResolvers();
    fault = route => route.fetch().then(async response => {
      await wait(2_400);
      await route.fulfill({ response });
    }).then(delayed.resolve, delayed.reject);
    const before = await capture();
    const point = await center(before, "probe.tile");
    for (let i = 0; i < 34; i++) { await mouse.click(...point); await wait(44); }
    assert(!fault, "No live input during burst");
    await delayed.promise;
    await observe("a completed gesture", s => taps(s) > taps(before) && !/Down/.test(item(s, "probe.status")?.label));
    const batches = calls.slice(mark).filter(c => c.name === "device_input");
    assert(batches.length > 1 && batches.every(c => c.events.length <= 64));
    assert(taps(await capture()) <= taps(before) + 34, "Duplicate taps");
    await ready();
    await tapOnce();
  });

  await check("recovery", async () => {
    const reject = route => route.fulfill({ json: { isError: true, content: [{ type: "text", text: "Test delivery failure" }] } });
    fault = reject;
    const screen = await capture();
    await mouse.click(...await center(screen, "probe.tile"));
    await byId("input-error").waitFor();
    assert.equal(taps(await capture()), taps(screen), "A rejected down became a tap");
    await byId("retry-input").click();
    await ready();
    await mouse.move(...await center(screen, "probe.tile"));
    await mouse.down();
    try {
      await observe("a held contact", s => /Down/.test(item(s, "probe.status")?.label));
      fault = reject;
    } finally { await mouse.up(); }
    await byId("input-error").waitFor();
    await observe("release after a rejected up", s => taps(s) === taps(screen) + 1 && !/Down/.test(item(s, "probe.status")?.label));
    await byId("retry-input").click();
    await ready();
    await tapOnce();
  });

  await check("fallback", async () => {
    await page.addInitScript(() => Object.defineProperty(window, "VideoDecoder", { value: undefined }));
    await page.reload();
    await page.waitForSelector('#screen-frame[data-input-ready="true"][data-live-input="false"]');
    await byId("video-error").waitFor();
    const before = await capture();
    await mouse.click(...await center(before, "probe.tile"), { delay: 880 });
    const held = await observe("one long press", s => taps(s) === taps(before) + 1 && /Hold/.test(item(s, "probe.status")?.label));
    await page.waitForSelector('#screen-frame[data-input-ready="true"][data-busy="false"]');

    // Deliver the tap, lose its successful reply, then hold the next screenshot.
    const lost = "Test lost the action reply";
    const replacement = Promise.withResolvers(), release = Promise.withResolvers();
    let attempts = 0, gate;
    const loseReply = async route => {
      const { name, arguments: args } = route.request().postDataJSON();
      if (args.sessionId !== sessionId || (args.deviceId && args.deviceId !== device)) return route.fallback();
      if (name === "device_action" && args.action.type === "tap") {
        if (++attempts === 1) {
          const response = await route.fetch({ timeout: 12_000, maxRedirects: 0 });
          if (!response.ok() || (await response.json()).isError) return route.fulfill({ response });
          gate = setTimeout(() => {
            errors.push("Timed out waiting for the replacement screenshot");
            replacement.resolve(false);
            release.resolve();
          }, 12_000);
        }
        return route.fulfill({ json: { isError: true, content: [{ type: "text", text: lost }] } });
      }
      if (gate && (name === "device_frame" || name === "device_capture")) {
        replacement.resolve(true);
        await release.promise;
      }
      return route.fallback();
    };
    await page.route("**/api/tool", loseReply);
    try {
      await mouse.click(...await center(held, "probe.tile"));
      await page.getByText(lost, { exact: true }).waitFor();
      assert(await replacement.promise, "No replacement screenshot requested");
      assert.equal(await frame.getAttribute("data-busy"), "false");
      await mouse.click(...await center(held, "probe.tile"));
      assert.equal(taps(await capture()), taps(held) + 1, "The first tap did not reach the simulator");
      assert.equal(attempts, 1, "The old screenshot accepted another tap");
      assert.equal(await frame.getAttribute("data-input-ready"), "false");
    } finally {
      clearTimeout(gate);
      release.resolve();
      await page.unroute("**/api/tool", loseReply);
    }
    await page.waitForSelector('#screen-frame[data-input-ready="true"][data-live-input="false"]');
    await tapOnce();
  });
  assert(passed.length && (!only || only.split(",").every(name => passed.includes(name))), "Unknown check name in --only");
  console.log(passed.length + " checks passed using " + (relay ? "MCP relay preview" : "preview") + " on " + selected.runtime);
} catch (error) {
  if (!page.isClosed()) {
    const notices = await page.locator('[role="alert"], [role="status"]:visible').allTextContents();
    console.error("Viewer messages", notices, errors);
  }
  throw error;
} finally {
  await browser.close();
}
