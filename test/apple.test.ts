import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { AppleHub, SessionExpiredError, appleToolData, resolveSimulatorType, scrollFromPoint, scrollGesture, scrollRegion, appearanceSettings, imageInfo, jpegDimensions, keyboardCommand, logicalDimensions, physicalDevices, pngDimensions, simulatorDevices, type AppleBoundary } from '../src/apple.js';
import { actionSchema } from '../src/shared.js';
import { DeviceOperations } from '../src/device-ops.js';
import { callHubTool } from '../src/mcp.js';
import { SessionRegistry } from '../src/session-registry.js';
import { GestureUnavailableError, SimulatorVideo, type VideoBatch } from '../src/video.js';

const simulator = { udid: 'sim-1', name: 'iPhone', state: 'Shutdown', isAvailable: true };
const simulatorList = JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [simulator] } });
const physicalList = JSON.stringify({ result: { devices: [{
  identifier: 'core-id', properties: {
    hardware: { udid: 'physical-1', platform: 'iOS', reality: 'physical' },
    software: { osVersionNumber: { stringValue: '27.0' } },
    state: { name: 'My iPhone' }, connection: { state: 'disconnected', pairingState: 'paired' },
  },
}] } });
const portrait = 'Device orientation: Portrait\nApplication, pid: 123\n Window, {{0.0, 0.0}, {440.0, 956.0}}, hitPoint: {220.0, 478.0}\n  Other, {{0.0, 0.0}, {956.0, 440.0}}, hitPoint: {220.0, 478.0}';
const landscape = 'Device orientation: Landscape Left\n Window, {{0.0, 0.0}, {956.0, 440.0}}, hitPoint: {478, 220}';
const nativeAppearance = { result: {
  userInterfaceStyle: 'light', textSize: 'Large', increaseContrast: false,
  reduceMotion: { enabled: false }, reduceTransparency: { enabled: false },
} };

function png(width = 1320, height = 2868): Buffer {
  const bytes = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20);
  return bytes;
}

function jpeg(width = 644, height = 1400): Buffer {
  // SOI, an APP0 segment to skip, then a baseline SOF0 header.
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  const sof = Buffer.alloc(11);
  sof.writeUInt16BE(0xffc0, 0); sof.writeUInt16BE(9, 2); sof[4] = 8;
  sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

async function fixture(t: TestContext, idleTimeoutMs = 60_000, video?: SimulatorVideo, operationDeadlineMs?: number) {
  const directory = await mkdtemp(join(tmpdir(), 'apple-hub-test-'));
  const screenshotPath = join(directory, 'native.png');
  const hierarchyPath = join(directory, 'native.txt');
  await writeFile(screenshotPath, png()); await writeFile(hierarchyPath, portrait);
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const commands: string[][] = [];
  let toolHook: ((name: string, args: Record<string, unknown>) => Promise<unknown | undefined>) | undefined;
  let commandHook: ((args: string[]) => Promise<string | undefined>) | undefined;
  let screen = png();
  let compressed: Buffer | undefined;
  let appearance: Object | undefined = nativeAppearance;
  let closed = false;
  const boundary: AppleBoundary = {
    async command(args) {
      commands.push(args);
      const override = await commandHook?.(args);
      if (override !== undefined) return override;
      if (args[0] === 'simctl' && args[1] === 'list') return simulatorList;
      if (args[0] === 'devicectl' && args.includes('list')) {
        await writeFile(args[args.indexOf('--json-output') + 1]!, physicalList);
      }
      if (args[0] === 'devicectl' && args.includes('info') && args.includes('appearance')) {
        if (!appearance) throw new Error('Appearance queries unsupported.');
        await writeFile(args[args.indexOf('--json-output') + 1]!, JSON.stringify(appearance));
      }
      if (args.includes('screenshot')) {
        const destination = args.includes('--destination') ? args[args.indexOf('--destination') + 1]! : args.at(-1)!;
        await writeFile(destination, screen);
      }
      return '';
    },
    async tool(name, args) {
      calls.push({ name, args });
      const override = await toolHook?.(name, args);
      if (override !== undefined) return override;
      if (name === 'DeviceInteractionStartSession') return { structuredContent: { interactionSessionKey: 'secret-key', deviceUUID: 'sim-1', deviceIsSimulator: true } };
      if (name === 'DeviceInteractionSynthesize') return { structuredContent: { screenshotPath, hierarchyPath, applicationState: 'Running' } };
      return { structuredContent: { userMessage: 'Closed.' } };
    },
    async compress(_input, output) {
      if (!compressed) throw new Error('sips unavailable.');
      await writeFile(output, compressed);
    },
    async close() { closed = true; },
  };
  const registry = new SessionRegistry(join(directory, 'registry'));
  const hub = new AppleHub({ boundary, idleTimeoutMs, video, registry, ...(operationDeadlineMs ? { operationDeadlineMs } : {}) });
  t.after(async () => {
    try { if (!closed) await hub.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  return { hub, boundary, calls, commands, screenshotPath, hierarchyPath, registry, directory,
    setToolHook(hook: typeof toolHook) { toolHook = hook; },
    setCommandHook(hook: typeof commandHook) { commandHook = hook; },
    setScreen(value: Buffer) { screen = value; },
    setAppearance(value: Object | undefined) { appearance = value; },
    setCompressed(value: Buffer | undefined) { compressed = value; },
    get closed() { return closed; },
  };
}

test('discovery parses current and legacy Apple JSON without duplicated simulated devices', () => {
  const renamed = simulatorDevices({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-3': [
    { ...simulator, name: 'Phone', deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-mini-A17-Pro' },
    { ...simulator, name: 'Watch tester', deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro' },
  ] } });
  assert.deepEqual(renamed.map(d => d.family), ['tablet', 'phone']);
  assert.deepEqual(simulatorDevices(simulatorList)[0], {
    id: 'sim-1', name: 'iPhone', kind: 'simulator', platform: 'iOS', runtime: 'iOS 27.2', state: 'Shutdown', available: true,
  });
  assert.deepEqual(physicalDevices(physicalList)[0], {
    id: 'physical-1', name: 'My iPhone', kind: 'device', platform: 'iOS', runtime: 'iOS 27.0', state: 'disconnected', available: true,
  });
  assert.equal(physicalDevices(JSON.stringify({ result: { devices: [{ hardwareProperties: { reality: 'simulated' } }] } })).length, 0);
  const legacy = { result: { devices: [{ identifier: 'legacy', hardwareProperties: { udid: 'legacy-udid', platform: 'watchOS' }, deviceProperties: { name: 'Watch', osVersionNumber: '27.0' }, connectionProperties: { tunnelState: 'unavailable', pairingState: 'paired' } }] } };
  assert.equal(physicalDevices(JSON.stringify(legacy))[0]?.available, false);
});

test('logical bounds use the root window and reject screenshot orientation mismatches', () => {
  assert.deepEqual(logicalDimensions(portrait, pngDimensions(png())), { width: 440, height: 956 });
  assert.deepEqual(logicalDimensions(landscape, { width: 2868, height: 1320 }), { width: 956, height: 440 });
  assert.throws(() => logicalDimensions(portrait, { width: 2868, height: 1320 }), /window bounds/);
  assert.throws(() => logicalDimensions(' Other, {{0, 0}, {440, 956}}'), /window bounds/);
});

test('appearance queries parse actual native values and leave missing values unknown', () => {
  assert.deepEqual(appearanceSettings(JSON.stringify(nativeAppearance)), {
    appearance: 'light', textSize: 'large', increasedContrast: false, reduceMotion: false, reduceTransparency: false,
  });
  assert.deepEqual(appearanceSettings(JSON.stringify({ result: { textSize: 'Accessibility Extra Extra Large', userInterfaceStyle: 'automatic' } })), { textSize: 'accessibility-extra-extra-large' });
  assert.equal(appearanceSettings(JSON.stringify({ result: { textSize: 'Unknown', reduceMotion: {} } })), undefined);
});

test('keyboard text is literal even when it contains command syntax, escapes or Unicode', () => {
  assert.equal(keyboardCommand('a \\\n🙂'), String.raw`sender keyboard kbd \u{61}\u{20}\u{5c}\u{a}\u{1f642}`);
  assert.throws(() => appleToolData({ isError: true, content: [{ type: 'text', text: 'Native error.' }] }), /Native error/);
  assert.deepEqual(appleToolData({ content: [{ type: 'text', text: '{"a":1}' }] }), { a: 1 });
});

test('sessions hide native secrets and AX disabled captures use screenshot commands only', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  assert.notEqual(session.id, 'secret-key');
  assert.equal(JSON.stringify(session).includes('secret-key'), false);
  const first = await f.hub.capture(session.id, { accessibilityEnabled: false });
  const second = await f.hub.capture(session.id);
  assert.equal(first.session.accessibilityEnabled, false);
  assert.equal(first.hierarchy, undefined);
  assert.deepEqual(second.coordinateSpace, { width: 440, height: 956 });
  assert.equal(f.calls.filter((call) => call.name === 'DeviceInteractionSynthesize').length, 1);
  assert.equal(f.commands.filter((args) => args.includes('screenshot')).length, 2);
  assert.equal(JSON.stringify(first).includes(f.screenshotPath), false);
  assert.equal(first.settings, undefined);
  assert.equal(f.commands.some(args => args.includes('appearance')), false, 'ordinary captures perform no settings discovery');
  assert.equal((await f.hub.settings(session.id)).settings?.appearance, 'light');
  f.setAppearance({ result: { userInterfaceStyle: 'dark', reduceMotion: { enabled: true } } });
  assert.deepEqual((await f.hub.settings(session.id)).settings, { appearance: 'dark', reduceMotion: true });
  f.setAppearance(undefined);
  assert.equal((await f.hub.settings(session.id)).settings, undefined);
  await f.hub.disconnect(session.id);
  assert.equal(f.calls.at(-1)?.name, 'DeviceInteractionEndSession');
  await assert.rejects(f.hub.capture(session.id), (error) => error instanceof SessionExpiredError && error.code === 'SESSION_EXPIRED');
});

test('simulator boot finishes before Xcode starts its interaction task', async (t) => {
  const f = await fixture(t);
  let booted = false;
  f.setCommandHook(async args => {
    if (args[0] === 'simctl' && args[1] === 'bootstatus') {
      assert.deepEqual(args, ['simctl', 'bootstatus', 'sim-1', '-b']);
      booted = true;
    }
    return undefined;
  });
  f.setToolHook(async name => {
    if (name === 'DeviceInteractionStartSession') assert.ok(booted, 'Xcode cannot interact until boot has finished');
    return undefined;
  });
  assert.ok((await f.hub.connect('sim-1')).observation.snapshot);
  await f.hub.disconnect((await f.hub.status()).sessions[0]!.id);
  f.setCommandHook(async args => {
    if (args[1] === 'bootstatus') throw new Error('Boot failed');
    return undefined;
  });
  const calls = f.calls.length;
  await assert.rejects(f.hub.connect('sim-1'), /Boot failed/);
  assert.equal(f.calls.length, calls, 'A failed boot does not start an Xcode interaction task');
});

test('reconnects and different devices use unique native session identifiers', async (t) => {
  const f = await fixture(t);
  const first = await f.hub.connect('sim-1');
  await f.hub.disconnect(first.id);
  const second = await f.hub.connect('sim-1');
  await f.hub.connect('physical-1');
  assert.notEqual(first.id, second.id);
  const identifiers = f.calls.filter((call) => call.name === 'DeviceInteractionStartSession').map((call) => call.args.sessionIdentifier);
  assert.equal(new Set(identifiers).size, 3, 'Xcode retains recently used names after EndSession.');
  assert.ok(identifiers.every((value) => /^Sim Stage [0-9A-F]{8}$/.test(String(value))));
});

test('concurrent connects reuse a single native session and actions serialize', async (t) => {
  const f = await fixture(t);
  const [session, duplicate] = await Promise.all([f.hub.connect('sim-1'), f.hub.connect('sim-1')]);
  assert.equal(session.id, duplicate.id);
  assert.equal(f.calls.filter((call) => call.name === 'DeviceInteractionStartSession').length, 1);
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  f.setToolHook(async (_name, args) => {
    if (args.interactionCommand === 't 100 200') { started(); await hold; }
    return undefined;
  });
  const tap = f.hub.action(session.id, { type: 'tap', x: 100, y: 200 }, { settle: false });
  const swipe = f.hub.action(session.id, { type: 'swipe', x: 200, y: 700, toX: 200, toY: 300, duration: 0.4 }, { settle: false });
  await waiting;
  assert.equal(f.calls.some((call) => call.args.interactionCommand === 't 200 700 f 200 300 0.4'), false);
  release(); await Promise.all([tap, swipe]);
  assert.deepEqual(f.calls.slice(-2).map((call) => call.args.interactionCommand), ['t 100 200', 't 200 700 f 200 300 0.4']);
  await assert.rejects(f.hub.action(session.id, { type: 'tap', x: 10000, y: 200 }), /outside/);
  await assert.rejects(f.hub.action(session.id, { type: 'tap', x: 440, y: 200 }), /outside/);
  await assert.rejects(f.hub.action(session.id, { type: 'tap', x: 439.99, y: 200 }), /outside/);
  await assert.rejects(f.hub.action(session.id, { type: 'tap', x: 100, y: 956 }), /outside/);
});

test('an accessibility retry observes again without repeating an executed action', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  f.setToolHook(async (_name, args) => args.interactionCommand === 't 100 200'
    ? { structuredContent: { screenshotPath: f.screenshotPath } } : undefined);
  await f.hub.action(session.id, { type: 'tap', x: 100, y: 200 }, { settle: false });
  assert.deepEqual(f.calls.slice(-2).map((call) => call.args.interactionCommand), ['t 100 200', '']);
});

test('external rotation refreshes logical coordinates while AX stays hidden', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  await f.hub.capture(session.id, { accessibilityEnabled: false });
  f.setScreen(png(2868, 1320));
  await writeFile(f.screenshotPath, png(956, 440)); await writeFile(f.hierarchyPath, landscape);
  const capture = await f.hub.capture(session.id);
  assert.equal(capture.screenshot?.width, 2868, 'keep the full-resolution simulator PNG after refreshing logical bounds');
  assert.deepEqual(capture.coordinateSpace, { width: 956, height: 440 });
  assert.equal(capture.hierarchy, undefined);
  assert.equal(capture.session.accessibilityEnabled, false);
});

test('failed hierarchy observations do not mix a new orientation with old logical coordinates', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  await writeFile(f.hierarchyPath, landscape);
  await assert.rejects(f.hub.capture(session.id), /window bounds/);
  const recovered = await f.hub.capture(session.id, { accessibilityEnabled: false });
  assert.equal(recovered.deviceOrientation, 'Portrait');
  assert.deepEqual(recovered.coordinateSpace, { width: 440, height: 956 });
});

test('device orientation remains observable when the application stays portrait and the tree is hidden', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  await writeFile(f.hierarchyPath, portrait.replace('Device orientation: Portrait', 'Device orientation: Landscape Left'));
  const rotated = await f.hub.action(session.id, { type: 'orientation', orientation: 'landscapeLeft' });
  assert.equal(rotated.deviceOrientation, 'Landscape Left');
  assert.deepEqual(rotated.coordinateSpace, { width: 440, height: 956 });
  const hidden = await f.hub.capture(session.id, { accessibilityEnabled: false });
  assert.equal(hidden.deviceOrientation, 'Landscape Left');
  assert.equal(hidden.hierarchy, undefined);
});

test('failed initial hierarchy capture closes the newly created native session', async (t) => {
  const f = await fixture(t);
  f.setToolHook(async (name) => name === 'DeviceInteractionSynthesize'
    ? { structuredContent: { screenshotPath: f.screenshotPath } } : undefined);
  await assert.rejects(f.hub.connect('sim-1'), /hierarchy is temporarily unavailable/);
  assert.equal(f.calls.at(-1)?.name, 'DeviceInteractionEndSession');
  assert.equal((await f.hub.status()).sessions.length, 0);
});

test('settings observe the rendered screen after native preferences change', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  const rendered = Buffer.concat([png(), Buffer.from('rendered-settings')]);
  f.setCommandHook(async args => {
    if (args.includes('screenshot')) {
      f.setScreen(rendered);
      await writeFile(f.screenshotPath, rendered);
    }
    return undefined;
  });
  const changed = await f.hub.settings(session.id, { appearance: 'dark' }, { screenshot: 'always', resolution: 'full' });
  assert.deepEqual(Buffer.from(changed.screenshot!.data, 'base64'), rendered);
});

test('settings use documented argument contracts for simulator and physical devices', async (t) => {
  const f = await fixture(t);
  const simulatorSession = await f.hub.connect('sim-1');
  await f.hub.settings(simulatorSession.id, { appearance: 'dark', textSize: 'large', increasedContrast: true, reduceMotion: true });
  assert.ok(f.commands.some((args) => args.join(' ') === 'simctl ui sim-1 appearance dark'));
  assert.ok(f.commands.some((args) => args.includes('--reduce-motion') && args.at(-1) === 'on'));
  const physicalSession = await f.hub.connect('physical-1');
  await f.hub.settings(physicalSession.id, { textSize: 'accessibility-large', reduceTransparency: false });
  const physical = f.commands.find((args) => args.includes('--larger-accessibility-sizes'))!;
  assert.ok(physical.includes('physical-1'));
  assert.deepEqual(physical.slice(physical.indexOf('--larger-accessibility-sizes')), ['--larger-accessibility-sizes', 'on', '--text-size', 'accessibility-large', '--reduce-transparency', 'off']);
  await f.hub.settings(physicalSession.id, { textSize: 'large' });
  assert.deepEqual(f.commands.filter((args) => args.includes('settings')).at(-1)?.slice(-4), ['--larger-accessibility-sizes', 'off', '--text-size', 'large']);
});

test('idle sessions close and active queued work prevents premature expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, 25);
  const session = await f.hub.connect('sim-1');
  let started!: () => void, ended!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const ending = new Promise<void>(resolve => { ended = resolve; });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  f.setToolHook(async (name, args) => {
    if (args.interactionCommand === 't 100 200') { started(); await hold; }
    if (name === 'DeviceInteractionEndSession') ended();
    return undefined;
  });
  const capture = f.hub.capture(session.id);
  const tap = f.hub.action(session.id, { type: 'tap', x: 100, y: 200 });
  const work = Promise.all([capture, tap]);
  await waiting;
  t.mock.timers.tick(45);
  assert.equal(f.calls.some(call => call.name === 'DeviceInteractionEndSession'), false);
  release();
  await work;
  t.mock.timers.tick(45);
  await ending;
  assert.equal(f.calls.filter(call => call.name === 'DeviceInteractionEndSession').length, 1);
  await assert.rejects(f.hub.capture(session.id), /expired or disconnected/);
});

test('idle cleanup reports a failed native release even after the viewer leaves', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, 25);
  await f.hub.connect('sim-1');
  f.setToolHook(async name => name === 'DeviceInteractionEndSession'
    ? { isError: true, content: [{ type: 'text', text: 'Xcode release failed.' }] } : undefined);
  const reported = new Promise<string>(resolve => {
    t.mock.method(console, 'error', (...args: unknown[]) => resolve(args.join(' ')));
  });
  t.mock.timers.tick(25);
  assert.match(await reported, /iPhone.*Xcode release failed/);
  assert.deepEqual((await f.hub.status()).sessions, []);
});

test('shutdown closes the bridge even if native EndSession fails', async (t) => {
  const f = await fixture(t);
  await f.hub.connect('sim-1');
  f.setToolHook(async (name) => name === 'DeviceInteractionEndSession'
    ? { isError: true, content: [{ type: 'text', text: 'Xcode disconnected.' }] } : undefined);
  await assert.rejects(f.hub.close(), /Xcode disconnected/);
  assert.equal(f.closed, true);
  await assert.rejects(f.hub.connect('sim-1'), /Sim Stage is closed/);
});

test('image headers report JPEG and PNG dimensions', () => {
  assert.deepEqual(jpegDimensions(jpeg(644, 1400)), { width: 644, height: 1400 });
  assert.deepEqual(imageInfo(jpeg()), { mimeType: 'image/jpeg', width: 644, height: 1400 });
  assert.deepEqual(imageInfo(png()), { mimeType: 'image/png', width: 1320, height: 2868 });
  assert.throws(() => jpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), /no frame header/);
});

test('live frames are compressed screenshots without hierarchy or settings queries', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  const synthesized = f.calls.filter((call) => call.name === 'DeviceInteractionSynthesize').length;
  const queries = f.commands.filter((args) => args.includes('appearance')).length;
  f.setCompressed(jpeg());
  const frame = await f.hub.frame(session.id);
  assert.deepEqual({ ...frame.screenshot, data: undefined }, { mimeType: 'image/jpeg', width: 644, height: 1400, data: undefined });
  assert.deepEqual(frame.coordinateSpace, { width: 440, height: 956 });
  assert.equal(frame.hierarchy, undefined);
  assert.equal(frame.settings, undefined);
  assert.ok(f.commands.at(-1)!.includes('--type=jpeg'));
  assert.equal(f.calls.filter((call) => call.name === 'DeviceInteractionSynthesize').length, synthesized);
  assert.equal(f.commands.filter((args) => args.includes('appearance')).length, queries);
  // Without a compressor the raw capture is sent instead of dropping the frame.
  f.setCompressed(undefined);
  assert.equal((await f.hub.frame(session.id)).screenshot!.mimeType, 'image/png');
});

test('a rotated live frame falls back to a full observation for new coordinates', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  f.setCompressed(jpeg(1400, 644));
  await writeFile(f.screenshotPath, png(2868, 1320)); await writeFile(f.hierarchyPath, landscape);
  const frame = await f.hub.frame(session.id);
  assert.deepEqual(frame.coordinateSpace, { width: 956, height: 440 });
  assert.equal(frame.screenshot!.mimeType, 'image/png');
  assert.equal(frame.hierarchy, landscape);
});

const settingsHierarchy = readFileSync(new URL('./fixtures/settings-hierarchy.txt', import.meta.url), 'utf8');

test('actions target elements by ref or label and observe again once the screen is idle', async (t) => {
  const f = await fixture(t);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  const capture = await f.hub.capture(session.id);
  assert.equal(capture.bundleId, 'com.apple.Preferences');
  const general = capture.elements!.find((element) => element.label === 'General')!;
  assert.equal(general.role, 'Button');

  await f.hub.action(session.id, { type: 'tap', element: { ref: general.ref } }, { snapshot: capture.snapshot });
  const commands = f.calls.filter((call) => call.name === 'DeviceInteractionSynthesize').slice(-2).map((call) => call.args.interactionCommand);
  assert.deepEqual(commands, ['t 201 406.3', ''], 'the settled observation follows the tap');
  assert.ok(f.commands.filter((args) => args.includes('--type=jpeg')).length >= 2, 'idle detection compares quick screenshots');

  await f.hub.action(session.id, { type: 'tap', element: { label: 'accessibility', role: 'Button' } }, { settle: false });
  assert.equal(f.calls.at(-1)?.args.interactionCommand, 't 201 458.3');
  await assert.rejects(f.hub.action(session.id, { type: 'tap', element: { ref: 'e999' } }, { snapshot: capture.snapshot }), /No element e999/);
  await assert.rejects(f.hub.action(session.id, { type: 'tap', element: { label: 'Search' } }), /elements match/);
  await assert.rejects(f.hub.action(session.id, { type: 'tap' }), /element target or both x and y/);

  await f.hub.action(session.id, { type: 'type', text: 'wifi', element: { role: 'SearchField', label: 'Search' } }, { settle: false });
  assert.equal(f.calls.at(-1)?.args.interactionCommand, 't 201 822 sender keyboard kbd \\u{77}\\u{69}\\u{66}\\u{69}');

  await f.hub.action(session.id, { type: 'launchApp', bundleId: 'com.apple.mobilesafari' }, { settle: false });
  assert.deepEqual(f.commands.at(-1), ['simctl', 'launch', 'sim-1', 'com.apple.mobilesafari']);
});

test('snapshot ids remain stable across equivalent captures', async (t) => {
  const f = await fixture(t);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  const first = await f.hub.capture(session.id);
  assert.equal((await f.hub.capture(session.id)).snapshot, first.snapshot);
  await writeFile(f.hierarchyPath, portrait);
  const changed = await f.hub.capture(session.id);
  assert.notEqual(changed.snapshot, first.snapshot);
  assert.equal((await f.hub.capture(session.id, { accessibilityEnabled: false })).elements, undefined);
});

test('scroll directions follow the content and stay inside the target', () => {
  const bounds = { width: 402, height: 874 };
  const screen = scrollRegion(undefined, bounds);
  const down = scrollGesture(screen, 'down', 0.6);
  assert.ok(down.from.y > down.to.y, 'revealing content below moves the finger up');
  assert.equal(down.from.x, 200.5);
  const right = scrollGesture(scrollRegion({ x: 26, y: 90, width: 164, height: 164 }, bounds), 'right', 1);
  assert.ok(right.from.x > right.to.x && right.from.x <= 190 && right.to.x >= 26);
  assert.throws(() => scrollRegion({ x: 0, y: 900, width: 402, height: 100 }, bounds), /not visible/);
});

test('agent captures are resized to logical points when a compressor is available', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  f.setCompressed(jpeg(440, 956));
  const agent = await f.hub.capture(session.id);
  assert.deepEqual([agent.screenshot!.mimeType, agent.screenshot!.width, agent.screenshot!.height], ['image/jpeg', 440, 956]);
  const viewer = await f.hub.capture(session.id, { resolution: 'full' });
  assert.deepEqual([viewer.screenshot!.mimeType, viewer.screenshot!.width], ['image/png', 1320]);
});

test('auto screenshots attach an image only when the element list cannot describe the screen', async (t) => {
  const f = await fixture(t);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  const described = await f.hub.capture(session.id, { screenshot: 'auto' });
  assert.ok(described.elements!.length >= 3);
  assert.equal(described.screenshot, undefined);
  assert.equal((await f.hub.action(session.id, { type: 'button', button: 'home' }, { settle: false, screenshot: 'auto' })).screenshot, undefined);
  assert.ok((await f.hub.capture(session.id, { screenshot: 'auto', accessibilityEnabled: false })).screenshot, 'a screen without elements needs its image');
  assert.equal((await f.hub.capture(session.id, { screenshot: 'never', accessibilityEnabled: false })).screenshot, undefined);
  await writeFile(f.hierarchyPath, portrait);
  assert.ok((await f.hub.capture(session.id, { screenshot: 'auto' })).screenshot, 'a nearly empty element list is not a description');
  assert.ok((await f.hub.capture(session.id)).screenshot, 'the viewer default always includes the image');
});

test('a windowless observation while the device starts keeps the previous coordinate space', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  await writeFile(f.hierarchyPath, 'Device orientation: Unknown\nApplication bundle identifier: com.apple.springboard\n');
  const capture = await f.hub.capture(session.id);
  assert.deepEqual(capture.coordinateSpace, { width: 440, height: 956 });
});

test('requests stuck behind an unresponsive device return before the host timeout and never run late', async (t) => {
  const f = await fixture(t, 60_000, undefined, 150);
  const session = await f.hub.connect('sim-1');
  let release!: () => void;
  const stuck = new Promise<void>(resolve => { release = resolve; });
  f.setToolHook(async (name, args) => {
    if (name === 'DeviceInteractionSynthesize' && args.interactionCommand === 't 100 200') await stuck;
    return undefined;
  });
  const first = f.hub.action(session.id, { type: 'tap', x: 100, y: 200 }, { settle: false });
  const queued = f.hub.action(session.id, { type: 'tap', x: 300, y: 300 }, { settle: false });
  await assert.rejects(first, /did not finish within/);
  await assert.rejects(queued, /still busy/);
  release();
  await f.hub.capture(session.id);
  assert.equal(f.calls.some(call => call.args.interactionCommand === 't 300 300'), false, 'an abandoned request never sends its input');
});

test('double taps and holds use the native grammar and reject incompatible input before mutation', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  await f.hub.action(session.id, { type: 'tap', x: 100, y: 200, clickCount: 2 }, { settle: false });
  await f.hub.action(session.id, { type: 'tap', x: 100, y: 200, duration: 0.8 }, { settle: false });
  assert.deepEqual(f.calls.slice(-2).map(call => call.args.interactionCommand), ['d 100 200', 't 100 200 0.8']);
  const count = f.calls.length;
  await assert.rejects(f.hub.action(session.id, { type: 'tap', x: 100, y: 200, clickCount: 2, duration: 0.8 }), /double tap cannot/);
  assert.equal(f.calls.length, count);
  for (const type of ['tap', 'scroll', 'type']) {
    const fields = { direction: 'down', text: 'hello' };
    assert.equal(actionSchema.safeParse({ type, ...fields, x: 100 }).success, false);
    assert.equal(actionSchema.safeParse({ type, ...fields, x: 100, y: 200, element: { ref: 'e1' } }).success, false);
  }
});

test('simulator keyboard keys and hardware buttons map to constrained native commands', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  for (const key of ['Return', 'Tab', 'Backspace', 'Home', 'Lock', 'VolumeUp', 'VolumeDown'] as const) {
    await f.hub.action(session.id, { type: 'pressKey', key }, { settle: false, simulatorOnly: true });
  }
  assert.deepEqual(f.calls.slice(-7).map(call => call.args.interactionCommand), [
    String.raw`sender keyboard kbd \u{a}`, String.raw`sender keyboard kbd \u{9}`, String.raw`sender keyboard kbd \u{8}`,
    'b h', 'b p', 'b u', 'b d',
  ]);
  assert.equal(actionSchema.safeParse({ type: 'pressKey', key: 'Cmd+A' }).success, false);
  assert.equal(actionSchema.safeParse({ type: 'pressKey', key: 'ArrowUp' }).success, false);
});

test('coordinate scroll starts at its requested point and clamps the endpoint', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  await f.hub.action(session.id, { type: 'scroll', direction: 'down', x: 200, y: 300, distance: 0.6 }, { settle: false });
  assert.equal(f.calls.at(-1)?.args.interactionCommand, 't 200 300 f 200 0 0.5');
  await f.hub.action(session.id, { type: 'scroll', direction: 'right', x: 400, y: 300, distance: 0.6 }, { settle: false });
  assert.equal(f.calls.at(-1)?.args.interactionCommand, 't 400 300 f 136 300 0.5');
  assert.throws(() => scrollFromPoint({ x: 200, y: 0 }, { width: 440, height: 956 }, 'down', 0.6), /no room/);
  const count = f.calls.length;
  await assert.rejects(f.hub.action(session.id, { type: 'scroll', direction: 'down', x: 440, y: 300, distance: 0.6 }), /outside/);
  assert.equal(f.calls.length, count);
});

test('simulator scrolling uses a paced path, keeps Xcode when unavailable and never duplicates uncertain input', async t => {
  const video = new SimulatorVideo();
  video.hasCapture = () => true;
  video.waitForIdle = () => Promise.resolve(true);
  const paths: unknown[] = [];
  video.path = async (_id, _device, events) => { paths.push([events[0], events.at(-1)]); };
  const f = await fixture(t, 60_000, video);
  const session = await f.hub.connect('sim-1');
  const scroll = () => f.hub.action(session.id, { type: 'scroll', direction: 'right', distance: .25, x: 220, y: 478 });
  await scroll();
  assert.deepEqual(paths, [[{ type: 'down', dt: 0, x: .5, y: .5 }, { type: 'up', dt: 64, x: .25, y: .5 }]]);
  video.path = async () => { throw new Error('Uncertain delivery'); };
  await assert.rejects(scroll(), /Uncertain delivery/);
  assert.equal(f.calls.filter(c => c.args.interactionCommand).length, 0);
  video.path = async () => { throw new GestureUnavailableError(); };
  await scroll();
  assert.deepEqual(f.calls.filter(c => c.args.interactionCommand).map(c => c.args.interactionCommand), ['t 220 478 f 110 478 0.5']);
});

test('typing rejects secure fields by ref, selector, coordinates and uncertain focus before input', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  await writeFile(f.hierarchyPath, "Window, {{0.0, 0.0}, {440.0, 956.0}}\n SecureTextField, {{10.0, 10.0}, {200.0, 40.0}}, label: 'Password', value: 'sample-secret-marker'\n TextField, {{10.0, 70.0}, {200.0, 40.0}}, label: 'Display name'");
  const capture = await f.hub.capture(session.id, { screenshot: 'never' });
  assert.equal(JSON.stringify(capture.elements).includes('sample-secret-marker'), false);
  f.calls.length = 0;
  for (const target of [{ element: { ref: 'e1' } }, { element: { label: 'Password' } }, { x: 110, y: 30 }, {}]) {
    await assert.rejects(f.hub.action(session.id, { type: 'type', text: 'sample-input', ...target }, { snapshot: capture.snapshot, settle: false }), /does not type into secure fields/);
  }
  assert.equal(f.calls.some(call => String(call.args.interactionCommand).includes('sample-input')), false);
  await f.hub.action(session.id, { type: 'type', text: 'Sample name', element: { label: 'Display name' } }, { settle: false });
  assert.match(String(f.calls.at(-1)?.args.interactionCommand), /^t 110 90 /);
  await writeFile(f.hierarchyPath, portrait + "\n SecureTextField, {{10.0, -70.0}, {200.0, 40.0}}, label: 'Password', Keyboard Focused");
  f.calls.length = 0;
  await assert.rejects(f.hub.action(session.id, { type: 'type', text: 'secret' }), /secure fields/);
  await assert.rejects(f.hub.keyboard(session.id, { type: 'text', text: 'secret' }), /secure fields/);
  assert.equal(f.calls.some(c => c.args.interactionCommand), false);
});

test('coordinate typing keeps focus and text input in one serialized operation', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  f.setToolHook(async (_name, args) => {
    if (args.interactionCommand === `t 100 200 ${keyboardCommand('hi')}`) { started(); await hold; }
    return undefined;
  });
  const typed = f.hub.action(session.id, { type: 'type', x: 100, y: 200, text: 'hi' }, { settle: false });
  const home = f.hub.action(session.id, { type: 'pressKey', key: 'Home' }, { settle: false });
  await waiting;
  assert.equal(f.calls.some(call => call.args.interactionCommand === 'b h'), false);
  release();
  await Promise.all([typed, home]);
  assert.deepEqual(f.calls.slice(-2).map(call => call.args.interactionCommand), [`t 100 200 ${keyboardCommand('hi')}`, 'b h']);
});

test('simulator-only operations reject physical sessions before capture or input', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('physical-1');
  const calls = f.calls.length;
  const commands = f.commands.length;
  await assert.rejects(f.hub.capture(session.id, { simulatorOnly: true }), /require a simulator session/);
  await assert.rejects(f.hub.action(session.id, { type: 'pressKey', key: 'Home' }, { simulatorOnly: true }), /require a simulator session/);
  await assert.rejects(f.hub.action(session.id, { type: 'launchApp', name: 'Safari' }, { snapshot: 1 }), /iOS simulator/);
  await assert.rejects(f.hub.action(session.id, { type: 'openURL', url: 'reader://articles/42' }, { snapshot: 1 }), /iOS simulator/);
  assert.equal((await callHubTool(f.hub, 'simulator_apps', { sessionId: session.id })).isError, true);
  await assert.rejects(f.hub.settings(session.id, { appearance: 'dark' }, { simulatorOnly: true }), /require a simulator session/);
  assert.equal(f.calls.length, calls);
  assert.equal(f.commands.length, commands);
});

test('computer-use observations expose requested elements without changing the viewer preference', async (t) => {
  const f = await fixture(t);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  await f.hub.capture(session.id, { accessibilityEnabled: false });
  const state = await f.hub.capture(session.id, { accessibilityEnabled: true, updateAccessibilityPreference: false, simulatorOnly: true });
  assert.ok(state.elements!.length > 0);
  assert.equal(state.session.accessibilityEnabled, false);
  const action = await f.hub.action(session.id, { type: 'tap', x: 100, y: 200 }, { accessibilityEnabled: true, settle: false });
  assert.ok(action.elements!.length > 0);
  assert.equal(action.session.accessibilityEnabled, false);
  const next = await f.hub.capture(session.id);
  assert.equal(next.elements, undefined);
  assert.equal(next.hierarchy, undefined);
  await f.hub.capture(session.id, { accessibilityEnabled: true });
  const screen = await f.hub.capture(session.id, { accessibilityEnabled: false, updateAccessibilityPreference: false });
  assert.equal(screen.hierarchy, undefined);
  assert.equal(screen.session.accessibilityEnabled, true);
});

test('settings mutations invalidate element snapshots even when the viewer hides accessibility', async (t) => {
  const f = await fixture(t);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  const observed = await f.hub.capture(session.id);
  const general = observed.elements!.find(element => element.label === 'General')!;
  await f.hub.capture(session.id, { accessibilityEnabled: false });
  assert.equal((await f.hub.settings(session.id, {})).snapshot, observed.snapshot);
  const changed = await f.hub.settings(session.id, { textSize: 'accessibility-large' });
  assert.equal(changed.snapshot, undefined);
  const count = f.calls.length;
  await assert.rejects(f.hub.action(session.id, { type: 'tap', element: { ref: general.ref } }, { snapshot: observed.snapshot }), /snapshot is stale/);
  assert.deepEqual(f.calls.slice(count).map(call => call.args.interactionCommand), ['']);
  const fresh = await f.hub.capture(session.id, { accessibilityEnabled: true, updateAccessibilityPreference: false });
  assert.notEqual(fresh.snapshot, observed.snapshot);
});

test('snapshot guards are checked when queued input executes and stale refs never send input', async (t) => {
  const f = await fixture(t);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  const capture = await f.hub.capture(session.id);
  const general = capture.elements!.find(element => element.label === 'General')!;
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  f.setToolHook(async (_name, args) => {
    if (args.interactionCommand === 't 100 200') {
      started(); await hold;
      await writeFile(f.hierarchyPath, portrait);
    }
    return undefined;
  });
  const first = f.hub.action(session.id, { type: 'tap', x: 100, y: 200 }, { settle: false });
  const stale = f.hub.action(session.id, { type: 'tap', element: { ref: general.ref } }, { snapshot: capture.snapshot, settle: false, simulatorOnly: true });
  const rejected = assert.rejects(stale, /snapshot is stale/);
  await waiting;
  const count = f.calls.length;
  release();
  await first; await rejected;
  assert.deepEqual(f.calls.slice(count).map(call => call.args.interactionCommand), [''], 'the second queued action only observes and never sends input');
});

test('failed input observations never replay input and invalidate the previous snapshot', async (t) => {
  const f = await fixture(t);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  const capture = await f.hub.capture(session.id);
  const general = capture.elements!.find(element => element.label === 'General')!;
  f.setToolHook(async name => name === 'DeviceInteractionSynthesize'
    ? { structuredContent: { screenshotPath: f.screenshotPath } } : undefined);
  const count = f.calls.length;
  await assert.rejects(f.hub.action(session.id, { type: 'tap', x: 100, y: 200 }, { settle: false }), /hierarchy is temporarily unavailable/);
  assert.deepEqual(f.calls.slice(count).map(call => call.args.interactionCommand), ['t 100 200', '', '']);
  f.setToolHook(undefined);
  const failedCount = f.calls.length;
  await assert.rejects(f.hub.action(session.id, { type: 'tap', element: { ref: general.ref } }, { snapshot: capture.snapshot }), /snapshot is stale/);
  assert.deepEqual(f.calls.slice(failedCount).map(call => call.args.interactionCommand), ['']);
  const recovered = await f.hub.capture(session.id);
  assert.notEqual(recovered.snapshot, capture.snapshot);
});

test('snapshot-protected actions re-observe external navigation before trusting refs', async (t) => {
  const f = await fixture(t);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  const observed = await f.hub.capture(session.id);
  const general = observed.elements!.find(element => element.label === 'General')!;
  await f.hub.capture(session.id, { accessibilityEnabled: false });
  // Manual navigation can change the native state without any hub operation.
  await writeFile(f.hierarchyPath, portrait);
  const count = f.calls.length;
  await assert.rejects(f.hub.action(session.id, { type: 'tap', element: { ref: general.ref } }, {
    snapshot: observed.snapshot, settle: false, simulatorOnly: true, accessibilityEnabled: true,
  }), /snapshot is stale/);
  assert.deepEqual(f.calls.slice(count).map(call => call.args.interactionCommand), ['']);
  assert.equal((await f.hub.status()).sessions[0]?.accessibilityEnabled, false);
});

test('snapshot-protected coordinates reject external rotation even with no accessibility elements', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  const observed = await f.hub.capture(session.id);
  assert.equal(observed.elements!.length, 0);
  await writeFile(f.screenshotPath, png(2868, 1320));
  await writeFile(f.hierarchyPath, landscape);
  const count = f.calls.length;
  await assert.rejects(f.hub.action(session.id, { type: 'tap', x: 100, y: 200 }, {
    snapshot: observed.snapshot, settle: false, simulatorOnly: true,
  }), /snapshot is stale/);
  assert.deepEqual(f.calls.slice(count).map(call => call.args.interactionCommand), ['']);
  const fresh = await f.hub.capture(session.id);
  assert.deepEqual(fresh.coordinateSpace, { width: 956, height: 440 });
  assert.notEqual(fresh.snapshot, observed.snapshot);
});

test('shutdown during discovery prevents a new native connection and repeated shutdown shares cleanup', async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const command = f.boundary.command;
  f.boundary.command = async (args, timeoutMs) => {
    if (args[0] === 'simctl' && args[1] === 'list') { started(); await hold; }
    return command(args, timeoutMs);
  };
  const connecting = f.hub.connect('sim-1');
  const rejected = assert.rejects(connecting, /Sim Stage is closed/);
  await waiting;
  const close = f.hub.close();
  assert.equal(f.hub.close(), close);
  release();
  await rejected; await close;
  assert.equal(f.calls.some(call => call.name === 'DeviceInteractionStartSession'), false);
  assert.equal(f.closed, true);
});

test('shutdown during native connection closes the returned native session without publishing success', async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  f.setToolHook(async name => {
    if (name === 'DeviceInteractionStartSession') { started(); await hold; }
    return undefined;
  });
  const connecting = f.hub.connect('sim-1');
  const rejected = assert.rejects(connecting, SessionExpiredError);
  await waiting;
  const close = f.hub.close();
  release();
  await rejected; await close;
  assert.equal(f.calls.filter(call => call.name === 'DeviceInteractionSynthesize').length, 0);
  assert.equal(f.calls.filter(call => call.name === 'DeviceInteractionEndSession').length, 1);
  assert.equal(f.closed, true);
});

test('live stream reads run alongside input and prevent idle expiry while pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const video = new SimulatorVideo();
  let release!: (value: VideoBatch) => void;
  const batch = new Promise<VideoBatch>(resolve => { release = resolve; });
  video.read = async () => batch;
  const stops: string[][] = [];
  video.stop = (sessionId, streamId) => { stops.push([sessionId, streamId]); };
  const f = await fixture(t, 25, video);
  const session = await f.hub.connect('sim-1');
  const reading = f.hub.streamRead(session.id, 'live-stream');
  await f.hub.action(session.id, { type: 'pressKey', key: 'Home' }, { settle: false });
  assert.equal(f.calls.at(-1)?.args.interactionCommand, 'b h', 'input does not wait for a live batch');
  t.mock.timers.tick(45);
  assert.equal(f.calls.some(call => call.name === 'DeviceInteractionEndSession'), false);
  const result: VideoBatch = { sessionId: session.id, streamId: 'live-stream', sequence: 0, frames: [], active: true };
  release(result);
  assert.equal(await reading, result);
  await f.hub.streamStop(session.id, 'live-stream');
  assert.deepEqual(stops, [[session.id, 'live-stream']]);
});

test('device activity reaches each live viewer once and never repeats typed text', async (t) => {
  const video = new SimulatorVideo();
  video.stream = async (sessionId) => ({ sessionId, streamId: 'a'.repeat(48), url: 'ws://127.0.0.1:1/video/test', format: 'h264', codec: 'avc1.42E01F', fps: 60 });
  let sequence = 0;
  video.read = async (sessionId, streamId) => ({ sessionId, streamId, sequence: sequence++, frames: [], active: true });
  const f = await fixture(t, 60_000, video);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  const capture = await f.hub.capture(session.id);
  const general = capture.elements!.find(element => element.label === 'General')!;
  await f.hub.action(session.id, { type: 'tap', x: 10, y: 20 }, { settle: false });
  const stream = await f.hub.stream(session.id);
  await f.hub.action(session.id, { type: 'tap', element: { ref: general.ref } }, { snapshot: capture.snapshot, settle: false });
  await f.hub.action(session.id, { type: 'type', text: 'correct horse battery' }, { settle: false });
  const batch = await f.hub.streamRead(session.id, stream.streamId!);
  assert.deepEqual(batch.activity?.map(item => ({ summary: item.summary, ref: item.ref, point: item.point })), [
    { summary: 'Tap “General”', ref: general.ref, point: general.point },
    { summary: 'Type text', ref: undefined, point: undefined },
  ], 'actions from before the stream started are not replayed');
  assert.equal(JSON.stringify(batch).includes('horse'), false);
  assert.equal((await f.hub.streamRead(session.id, stream.streamId!)).activity, undefined, 'each action is delivered once');
});

test('live stream reads guard simulator ownership and reject results after disconnect', async (t) => {
  const video = new SimulatorVideo();
  let reads = 0;
  let stops = 0;
  let release!: (value: VideoBatch) => void;
  const batch = new Promise<VideoBatch>(resolve => { release = resolve; });
  video.read = async () => { reads++; return batch; };
  video.stop = () => { stops++; };
  const f = await fixture(t, 60_000, video);
  const physical = await f.hub.connect('physical-1');
  await assert.rejects(f.hub.streamRead(physical.id, 'stream'), /supports Apple simulators/);
  await assert.rejects(f.hub.streamStop(physical.id, 'stream'), /supports Apple simulators/);
  await assert.rejects(f.hub.streamRead('missing-session', 'stream'), SessionExpiredError);
  assert.equal(reads, 0);
  assert.equal(stops, 0);
  const session = await f.hub.connect('sim-1');
  const reading = f.hub.streamRead(session.id, 'stream');
  const rejected = assert.rejects(reading, SessionExpiredError);
  await f.hub.disconnect(session.id);
  release({ sessionId: session.id, streamId: 'stream', sequence: 0, frames: [], active: true });
  await rejected;
  assert.equal(reads, 1);
  await assert.rejects(f.hub.streamStop(session.id, 'stream'), SessionExpiredError);
  assert.equal(stops, 0);
});

test('relay errors after device disconnect report session expiry to the viewer', async (t) => {
  const video = new SimulatorVideo();
  let reject!: (error: Error) => void;
  const batch = new Promise<VideoBatch>((_resolve, rejectPromise) => { reject = rejectPromise; });
  video.read = async () => batch;
  const f = await fixture(t, 60_000, video);
  const session = await f.hub.connect('sim-1');
  const reading = f.hub.streamRead(session.id, 'stream');
  const rejected = assert.rejects(reading, (error: unknown) => error instanceof SessionExpiredError && error.code === 'SESSION_EXPIRED');
  await f.hub.disconnect(session.id);
  reject(new Error('Simulator video stream stopped.'));
  await rejected;
});

test('live input reaches the simulator helper without Xcode or the serial device queue', async (t) => {
  const video = new SimulatorVideo();
  const inputs: unknown[] = [];
  video.input = async (sessionId, events) => { inputs.push([sessionId, events]); };
  const f = await fixture(t, 60_000, video);
  const physical = await f.hub.connect('physical-1');
  await assert.rejects(f.hub.input(physical.id, [{ type: 'home', dt: 0 }]), /supports Apple simulators/);
  await assert.rejects(f.hub.input('missing-session', [{ type: 'home', dt: 0 }]), SessionExpiredError);
  const session = await f.hub.connect('sim-1');
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  f.setToolHook(async name => {
    if (name === 'DeviceInteractionSynthesize') { entered(); await new Promise<void>(resolve => { release = resolve; }); }
    return undefined;
  });
  const observing = f.hub.capture(session.id);
  await blocked;
  const calls = f.calls.length;
  await f.hub.input(session.id, [{ type: 'down', x: 0.5, y: 0.25, dt: 0 }]);
  assert.deepEqual(inputs, [[session.id, [{ type: 'down', x: 0.5, y: 0.25, dt: 0 }]]], 'input is delivered while an observation is pending');
  assert.equal(f.calls.length, calls);
  release();
  await observing;
});

test('keyboard input stops before dispatch when its viewer closes or cancels during a read', async t => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  const stream = await f.hub.stream(session.id);
  const input = { type: 'text', text: 'text for the previous field' } as const;
  f.setToolHook(async () => {
    f.setToolHook(undefined);
    await f.hub.streamStop(session.id, stream.streamId!);
  });
  await assert.rejects(f.hub.keyboard(session.id, input, stream.streamId), /viewer stopped/);
  const pending = new AbortController();
  f.setToolHook(async () => {
    f.setToolHook(undefined);
    pending.abort();
  });
  await assert.rejects(f.hub.keyboard(session.id, input, undefined, pending.signal), { name: 'AbortError' });
  assert.equal(f.calls.some(c => c.args.interactionCommand), false);
});

test('viewer input invalidates a queued action during fresh target resolution even when the tree stayed the same', async t => {
  const video = new SimulatorVideo();
  video.input = async () => {};
  const f = await fixture(t, 60_000, video);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  f.setToolHook(async () => {
    f.setToolHook(undefined);
    await f.hub.input(session.id, [{ type: 'home', dt: 0 }]);
  });
  await assert.rejects(f.hub.action(session.id, { type: 'tap', element: { label: 'General' } }, { settle: false }), /interrupted/);
  assert.equal(f.calls.some(c => c.args.interactionCommand), false);
  assert.ok((await f.hub.capture(session.id)).snapshot);
});

test('scripted paths validate both contacts and deliver paired points against the current bounds', async t => {
  const video = new SimulatorVideo();
  const paths: unknown[] = [];
  video.path = async (_session, _device, events) => { paths.push(events); };
  const f = await fixture(t, 60_000, video);
  const session = await f.hub.connect('sim-1');
  const start = { x: 110, y: 239, dt: 0, second: { x: 330, y: 717 } };
  const end = { x: 220, y: 478, dt: 100, second: { x: 110, y: 239 } };
  const play = (points: (typeof start | { x: number; y: number; dt: number })[]) =>
    f.hub.action(session.id, { type: 'path', points }, { settle: false });
  await assert.rejects(play([start, { ...end, second: { x: 440, y: 100 } }]), /outside/);
  await assert.rejects(play([start, { x: 110, y: 100, dt: 1 }]), /contacts/);
  await assert.rejects(play([start, ...Array(6).fill({ ...end, dt: 1000 })]), /five seconds/);
  await play([start, end]);
  assert.deepEqual(paths, [[
    { type: 'down', x: .25, y: .25, dt: 0, second: { x: .75, y: .75 } },
    { type: 'up', x: .5, y: .5, dt: 100, second: { x: .25, y: .25 } },
  ]]);
});

const inUse = (key: string) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ data: `The target device is already in use by a different session with key '${key}'. If that session is no longer needed, stop it first and retry.`, type: 'error' }) }] });
/** Above macOS's process ID limit, so never a live process. */
const crashedPid = 999_999;

async function presentationFixture(t: TestContext, video?: SimulatorVideo) {
  const f = await fixture(t, 60_000, video);
  const id = crypto.randomUUID();
  const guest = { slow: false, failWrite: false, beforeRead: async () => {} };
  f.setCommandHook(async args => {
    if (args[0] !== 'simctl') return;
    if (args[1] === 'list') return JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [{ ...simulator, udid: id }] } });
    if (args.includes('-g')) {
      await guest.beforeRead();
      return `com.apple.UIKit.SimulatorSlowMotionAnimationState ${Number(guest.slow)}`;
    }
    if (args.includes('-s')) {
      if (guest.failWrite) throw new Error('Guest unavailable.');
      guest.slow = args[6] === '1';
    }
  });
  const session = await f.hub.connect(id);
  return { f, guest, session, id };
}

test('simulator app lookup filters names and IDs but launch requires a unique exact name', async t => {
  const { f, session, id } = await presentationFixture(t);
  const apps = [
    { name: 'Notes', id: 'com.example.notes', user: true },
    { name: 'NOTES', id: 'com.system.notes', user: false },
    { name: 'Reader', id: 'dev.example.books', user: true },
    { name: 'Unsafe', id: '--console', user: true },
  ];
  Reflect.set(f.hub, 'deviceOps', new DeviceOperations(async (device, operation) => {
    assert.equal(device, id);
    assert.equal(operation, 'apps');
    return { apps };
  }));
  const sessionId = session.id;
  for (const query of ['READ', 'Books']) {
    const result = await callHubTool(f.hub, 'simulator_apps', { sessionId, query });
    assert.deepEqual(result.content, [{ type: 'text', text: '["Reader","dev.example.books"]' }]);
  }
  const open = (name: string) => callHubTool(f.hub, 'device_action', { sessionId, action: { type: 'launchApp', name }, settle: false, screenshot: 'never' });
  for (const name of ['Read', 'Notes', 'Unsafe']) assert.equal((await open(name)).isError, true);
  await writeFile(f.hierarchyPath, 'Application bundle identifier: dev.example.books\n' + portrait);
  const state = (await open('reader'))._meta?.['sim-stage/data'] as { bundleId?: string };
  assert.equal(state.bundleId, 'dev.example.books');
  assert.deepEqual(f.commands.filter(args => args[1] === 'launch'), [['simctl', 'launch', id, 'dev.example.books']]);
  assert.equal(f.calls.some(call => call.args.interactionCommand), false);
});

test('a disconnect during app discovery cancels the pending launch', async t => {
  const { f, session } = await presentationFixture(t);
  let closing: Promise<void> | undefined;
  Reflect.set(f.hub, 'deviceOps', new DeviceOperations(async () => {
    closing = f.hub.disconnect(session.id);
    return { apps: [{ name: 'Reader', id: 'dev.example.books', user: true }] };
  }));
  await assert.rejects(f.hub.action(session.id, { type: 'launchApp', name: 'Reader' }), SessionExpiredError);
  await closing;
  assert.equal(f.commands.some(args => args[1] === 'launch'), false);
});

test('opening an app link returns a fresh observation and never replays uncertain input', async t => {
  const { f, session, id } = await presentationFixture(t);
  const action = { type: 'openURL', url: 'reader://articles/42' } as const;
  f.setCommandHook(async args => {
    if (args[1] === 'openurl') await writeFile(f.hierarchyPath, 'Application bundle identifier: dev.example.books\n' + portrait);
    return undefined;
  });
  const result = await f.hub.action(session.id, action, { settle: false });
  assert.equal(result.bundleId, 'dev.example.books');
  assert.notEqual(result.snapshot, session.observation.snapshot);
  const url = 'reader://articles/43?code=private-code';
  f.setCommandHook(async args => { throw new Error('lost reply for ' + args.join(' ')); });
  const unknown = await callHubTool(f.hub, 'device_action', { sessionId: session.id, action: { type: 'openURL', url } });
  assert.equal(unknown.isError, true);
  assert.doesNotMatch(JSON.stringify(unknown), /reader:\/\/|private-code/);
  assert.deepEqual(f.commands.filter(args => args[1] === 'openurl'), [
    ['simctl', 'openurl', id, action.url], ['simctl', 'openurl', id, url],
  ]);
});

for (const { scenario, source, changeAt } of [
  { scenario: 'a stale first read before the app changes', source: 'Application bundle identifier: com.apple.mobilesafari\n' + portrait, changeAt: 2 },
  { scenario: 'immediate navigation within the same app', source: settingsHierarchy.replaceAll("label: 'General'", "label: 'Account'"), changeAt: 1 },
  { scenario: 'a link to the current screen', source: settingsHierarchy, changeAt: 0 },
]) test(`opening a link handles ${scenario} without replay`, async t => {
  const { f, session } = await presentationFixture(t);
  // Viewer navigation since connect can leave the session's snapshot behind.
  await writeFile(f.hierarchyPath, source);
  let reads = 0;
  f.setToolHook(async (name, args) => {
    if (name !== 'DeviceInteractionSynthesize' || !f.commands.some(command => command[1] === 'openurl')) return;
    assert.equal(args.interactionCommand, '');
    if (++reads === changeAt) await writeFile(f.hierarchyPath, settingsHierarchy);
  });
  const result = await f.hub.action(session.id, { type: 'openURL', url: 'App-prefs:root=General' }, { screenshot: 'never' });
  assert.equal(result.bundleId, 'com.apple.Preferences');
  assert.ok(result.elements?.some(element => element.label === 'General'));
  assert.equal(result.settled, changeAt !== 0);
  assert.equal(reads, changeAt || 2);
  assert.equal(f.commands.filter(args => args[1] === 'openurl').length, 1);
  if (!changeAt) {
    await f.hub.capture(session.id, { background: true });
    assert.equal(reads, 3, 'an unchanged screen must not be cached as settled');
  }
});

test('a link with active video waits for motion to finish before accepting the first quiet screen', async t => {
  const video = new SimulatorVideo();
  const { f, session } = await presentationFixture(t, video);
  const source = 'Application bundle identifier: com.apple.mobilesafari\n' + portrait;
  await writeFile(f.hierarchyPath, source);
  let waits = 0;
  video.waitForIdle = async () => {
    if (++waits === 1) return false;
    await writeFile(f.hierarchyPath, settingsHierarchy);
    return true;
  };
  const result = await f.hub.action(session.id, { type: 'openURL', url: 'App-prefs:root=General' }, { screenshot: 'never' });
  assert.equal(result.bundleId, 'com.apple.Preferences');
  assert.equal(result.settled, true);
  assert.equal(f.commands.filter(args => args[1] === 'openurl').length, 1);
});

test('temporary controls require a single holder and restore before handing off a shared simulator', async t => {
  const { f, guest, session, id } = await presentationFixture(t);
  const other = new AppleHub({ boundary: f.boundary, registry: new SessionRegistry(join(f.directory, 'registry')) });
  t.after(() => other.close());
  const slow = { type: 'set', control: 'slow', enabled: true } as const;
  await f.hub.utilities(session.id, slow);
  assert.equal(guest.slow, true);
  f.setToolHook(async name => name === 'DeviceInteractionStartSession' ? inUse('secret-key') : undefined);
  const joined = await other.connect(id, { share: true });
  await assert.rejects(other.utilities(joined.id, { ...slow, enabled: false }), /exclusive access/);
  assert.equal(guest.slow, true);
  await f.hub.disconnect(session.id);
  assert.equal(guest.slow, false);
  await other.utilities(joined.id, slow);
  assert.equal(guest.slow, true);
  await other.utilities(joined.id, { type: 'restore' });
  assert.equal(guest.slow, false);
  await other.disconnect(joined.id);
});

test('disconnect during a pending control read prevents the late write', async t => {
  const { f, guest, session } = await presentationFixture(t);
  let start!: () => void, finish!: () => void;
  const reading = new Promise<void>(resolve => { start = resolve; });
  const hold = new Promise<void>(resolve => { finish = resolve; });
  guest.beforeRead = async () => { start(); await hold; };
  const change = f.hub.utilities(session.id, { type: 'set', control: 'slow', enabled: true });
  await reading;
  const closing = f.hub.disconnect(session.id);
  finish();
  await assert.rejects(change, SessionExpiredError);
  await closing;
  assert.equal(f.commands.some(args => args.includes('-s')), false);
});

test('concurrent disconnects report both a failed restore and a failed native release', async t => {
  const { f, guest, session } = await presentationFixture(t);
  await f.hub.utilities(session.id, { type: 'set', control: 'slow', enabled: true });
  guest.failWrite = true;
  f.setToolHook(async name => name === 'DeviceInteractionEndSession'
    ? { isError: true, content: [{ type: 'text', text: 'Xcode did not release the device.' }] } : undefined);
  const disconnect = () => callHubTool(f.hub, 'device_disconnect', { sessionId: session.id });
  for (const result of await Promise.all([disconnect(), disconnect()])) {
    assert.equal(result._meta?.errorCode, 'SESSION_EXPIRED');
    const message = result.content[0];
    assert.equal(message.type, 'text');
    assert.match(message.text, /Could not restore Slow animations.*Xcode did not release the device/);
  }
  assert.equal(f.calls.filter(call => call.name === 'DeviceInteractionEndSession').length, 1);
  assert.deepEqual((await f.hub.status()).sessions, []);
});

test('busy devices require explicit sharing and remain running for the other server', async (t) => {
  const f = await fixture(t);
  const other = new SessionRegistry(join(f.directory, 'registry'), process.ppid);
  await other.hold({ key: 'Sim Stage 0A0B0C0D', deviceId: 'sim-1', deviceName: 'iPhone' }, 'other-session');
  f.setToolHook(async name => name === 'DeviceInteractionStartSession' ? inUse('Sim Stage 0A0B0C0D') : undefined);
  await assert.rejects(f.hub.connect('sim-1'), /in use by another Sim Stage instance/);
  assert.equal(f.calls.length, 0, 'busy refusal happens before native input or boot');
  const session = await f.hub.connect('sim-1', { share: true });
  assert.equal(session.origin, 'sim-stage');
  assert.equal(f.calls.at(-1)?.args.interactSessionKey, 'Sim Stage 0A0B0C0D');
  assert.equal(JSON.stringify(session).includes('0A0B0C0D'), false, 'the key stays on the server');
  assert.deepEqual((await f.hub.status()).elsewhere, [{ deviceId: 'sim-1', deviceName: 'iPhone', holders: 1, owners: [other.instance] }]);
  await f.hub.disconnect(session.id);
  assert.equal(f.calls.some(call => call.name === 'DeviceInteractionEndSession'), false);
  assert.deepEqual((await other.find('Sim Stage 0A0B0C0D'))?.holders.map(holder => holder.sessionId), ['other-session']);
});

test('a session left by a crashed Sim Stage server is adopted and ended by the last holder', async (t) => {
  const f = await fixture(t);
  await new SessionRegistry(join(f.directory, 'registry'), crashedPid).hold({ key: 'Sim Stage DEADBEEF', deviceId: 'sim-1', deviceName: 'iPhone' }, 'gone');
  f.setToolHook(async name => name === 'DeviceInteractionStartSession' ? inUse('Sim Stage DEADBEEF') : undefined);
  const session = await f.hub.connect('sim-1');
  assert.equal(session.origin, 'sim-stage');
  assert.deepEqual((await f.hub.status()).elsewhere, []);
  await f.hub.disconnect(session.id);
  assert.deepEqual(f.calls.at(-1), { name: 'DeviceInteractionEndSession', args: { interactionSessionKey: 'Sim Stage DEADBEEF' } });
});

test("another tool's session is joined only with takeOver and never ended", async (t) => {
  const f = await fixture(t);
  f.setToolHook(async name => name === 'DeviceInteractionStartSession' ? inUse('Verify Login Flow') : undefined);
  await assert.rejects(f.hub.connect('sim-1'), /in use by another tool's Xcode session.*takeOver: true/);
  assert.equal(f.calls.some(call => call.name === 'DeviceInteractionSynthesize'), false, 'nothing touches the device before consent');
  const session = await f.hub.connect('sim-1', { takeOver: true });
  assert.equal(session.origin, 'other-tool');
  assert.equal(f.calls.at(-1)?.args.interactSessionKey, 'Verify Login Flow');
  await f.hub.disconnect(session.id);
  assert.equal(f.calls.some(call => call.name === 'DeviceInteractionEndSession'), false);
});

test('a session Xcode ended elsewhere expires, and the next connect starts fresh', async (t) => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  f.setToolHook(async name => name === 'DeviceInteractionSynthesize'
    ? { isError: true, content: [{ type: 'text', text: JSON.stringify({ data: 'Session not found. It may have already been closed, or the identifier is wrong', type: 'error' }) }] } : undefined);
  await assert.rejects(f.hub.capture(session.id), SessionExpiredError);
  assert.deepEqual((await f.hub.status()).sessions, []);
  f.setToolHook(undefined);
  const fresh = await f.hub.connect('sim-1');
  assert.notEqual(fresh.id, session.id);
  assert.equal(fresh.origin, 'new');
});

test('a disconnected Xcode channel retires the broken session without replaying an uncertain command', async t => {
  const f = await fixture(t);
  const session = await f.hub.connect('sim-1');
  f.setToolHook(async name => name === 'DeviceInteractionSynthesize'
    ? { isError: true, content: [{ type: 'text', text: 'Channel disconnected' }] } : undefined);
  await assert.rejects(f.hub.action(session.id, { type: 'tap', x: 30, y: 30 }, { settle: false }), SessionExpiredError);
  assert.deepEqual((await f.hub.status()).sessions, []);
  f.setToolHook(undefined);
  assert.notEqual((await f.hub.connect('sim-1')).id, session.id);
  assert.equal(f.calls.filter(c => c.args.interactionCommand).length, 1);
});

test('a new gesture stops remaining appearance mutations between simulator commands', async t => {
  const video = new SimulatorVideo();
  video.input = async () => {};
  const f = await fixture(t, 60_000, video);
  const session = await f.hub.connect('sim-1');
  f.setCommandHook(async args => {
    if (args[1] === 'ui') await f.hub.input(session.id, [{ type: 'home', dt: 0 }]);
    return undefined;
  });
  await assert.rejects(f.hub.settings(session.id, { appearance: 'dark', increasedContrast: true, reduceMotion: true }), /Viewer input interrupted/);
  assert.deepEqual(f.commands.filter(args => args[1] === 'ui' || args.includes('settings')), [['simctl', 'ui', 'sim-1', 'appearance', 'dark']]);
});

test('servers sharing native bookkeeping keep independent viewer selections', async (t) => {
  const f = await fixture(t);
  f.setToolHook(async (name, args) => name === 'DeviceInteractionStartSession' ? { structuredContent: { interactionSessionKey: `key-${args.deviceIdentifier}` } } : undefined);
  const other = new AppleHub({ boundary: f.boundary, registry: new SessionRegistry(join(f.directory, 'registry')) });
  t.after(() => other.close());
  const first = await f.hub.connect('sim-1');
  assert.equal((await other.status()).focus, undefined, 'a new viewer has no global selection to join');
  await other.connect('physical-1');
  assert.equal((await f.hub.status()).focus?.deviceId, 'sim-1');
  assert.equal((await f.hub.frame(first.id)).focus, undefined, 'another server cannot redirect still frames');
  assert.equal((await other.status()).focus?.deviceId, 'physical-1');
});

test('simultaneous default connections have only one controller; losing server sends no native start', async t => {
  const f = await fixture(t);
  const other = new AppleHub({ boundary: f.boundary, registry: new SessionRegistry(join(f.directory, 'registry')) });
  t.after(() => other.close());
  const outcomes = await Promise.allSettled([f.hub.connect('sim-1'), other.connect('sim-1')]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  const refused = outcomes.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.equal(refused.reason.code, 'DEVICE_BUSY');
  assert.equal(f.calls.filter(call => call.name === 'DeviceInteractionStartSession').length, 1);
});

test('simulator deletion drains queued input before native release and refuses shutdown failures', async t => {
  const f = await fixture(t);
  await f.registry.markCreated('sim-1');
  const session = await f.hub.connect('sim-1');
  const blocked = await callHubTool(f.hub, 'simulator_delete', { deviceId: 'sim-1', requireDisconnected: true });
  assert.equal(blocked._meta?.errorCode, 'DEVICE_BUSY');
  assert.equal((await f.hub.status()).sessions[0]?.id, session.id);
  assert.equal(f.commands.some(args => args[1] === 'shutdown' || args[1] === 'delete'), false);
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  f.setToolHook(async (name, args) => {
    if (name === 'DeviceInteractionSynthesize' && args.interactionCommand) { entered(); await gate; }
    return undefined;
  });
  const action = f.hub.action(session.id, { type: 'button', button: 'home' }, { settle: false });
  await started;
  const deleting = f.hub.deleteSimulator('sim-1');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.calls.some(call => call.name === 'DeviceInteractionEndSession'), false);
  assert.equal(f.commands.some(args => args[1] === 'delete'), false);
  finish();
  await Promise.all([action, deleting]);
  assert.ok(f.commands.some(args => args.join(' ') === 'simctl delete sim-1'));

  const failed = await fixture(t);
  await failed.registry.markCreated('sim-1');
  failed.setCommandHook(async args => {
    if (args[1] === 'list') return JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [{ ...simulator, state: 'Booted' }] } });
    if (args[1] === 'shutdown') throw new Error('shutdown failed');
    return undefined;
  });
  await assert.rejects(failed.hub.deleteSimulator('sim-1'), /shutdown failed/);
  assert.equal(failed.commands.some(args => args[1] === 'delete'), false);
  assert.equal((await failed.registry.creationOwnership())['sim-1']?.owned, true, 'a failed shutdown preserves ownership and never erases');
});

test('connecting another device points viewers of the first at it', async (t) => {
  const f = await fixture(t);
  f.setToolHook(async (name, args) => name === 'DeviceInteractionStartSession' ? { structuredContent: { interactionSessionKey: `key-${args.deviceIdentifier}` } } : undefined);
  const first = await f.hub.connect('sim-1');
  assert.equal((await f.hub.frame(first.id)).focus, undefined);
  await f.hub.connect('physical-1');
  assert.equal((await f.hub.frame(first.id)).focus?.deviceId, 'physical-1');
  assert.equal((await f.hub.status()).focus?.deviceId, 'physical-1');
  assert.equal((await f.hub.connect('sim-1')).origin, 'this-server');
  assert.equal((await f.hub.frame(first.id)).focus, undefined, 'reconnecting refocuses the first device');
});

const runtimesList = JSON.stringify({ runtimes: [
  { name: 'iOS 26.4', identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-4', version: '26.4', platform: 'iOS', isAvailable: true, supportedDeviceTypes: [{ name: 'iPhone 17 Pro', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro' }] },
  { name: 'iOS 27.2', identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2', version: '27.2', platform: 'iOS', isAvailable: true, supportedDeviceTypes: [{ name: 'iPhone 17 Pro', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro' }, { name: 'iPhone 18 Pro', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro' }] },
  { name: 'watchOS 27.0', identifier: 'com.apple.CoreSimulator.SimRuntime.watchOS-27-0', version: '27.0', platform: 'watchOS', isAvailable: true, supportedDeviceTypes: [{ name: 'Apple Watch Ultra 4 (49mm)', identifier: 'com.apple.CoreSimulator.SimDeviceType.Apple-Watch-Ultra-4-49mm' }] },
  { name: 'iOS 28.0', identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-28-0', version: '28.0', platform: 'iOS', isAvailable: false, supportedDeviceTypes: [{ name: 'iPhone 17 Pro', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro' }] },
] });

test('simulator types resolve by name to the newest installed runtime, or the requested one', () => {
  assert.deepEqual(resolveSimulatorType(runtimesList, 'iphone 17 pro'), { deviceType: { name: 'iPhone 17 Pro', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro' }, runtime: { name: 'iOS 27.2', identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2' } });
  assert.equal(resolveSimulatorType(runtimesList, 'iPhone 17 Pro', 'iOS 26').runtime.name, 'iOS 26.4');
  assert.equal(resolveSimulatorType(runtimesList, 'iPhone 17 Pro', '26.4').runtime.name, 'iOS 26.4');
  assert.equal(resolveSimulatorType(runtimesList, 'com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro').deviceType.name, 'iPhone 18 Pro');
  assert.throws(() => resolveSimulatorType(runtimesList, 'iPhone Pro'), /“iPhone Pro” is not a simulator type.*iPhone 17 Pro, iPhone 18 Pro, Apple Watch Ultra 4 \(49mm\)/);
  assert.throws(() => resolveSimulatorType(runtimesList, 'iPhone 17 Pro', 'watchOS'), /not a simulator type for watchOS\. Choose one of: Apple Watch Ultra 4 \(49mm\)\./);
  assert.throws(() => resolveSimulatorType(runtimesList, 'iPhone 17 Pro', 'iOS 30'), /No installed simulator runtime matches “iOS 30”/);
});

test('simulators are created and cloned for testing, and only those Sim Stage made are deleted', async (t) => {
  const f = await fixture(t);
  const created = '6F0C1B2A-0000-4000-8000-000000000001';
  let devices: Record<string, unknown>[] = [simulator];
  f.setCommandHook(async args => {
    if (args[0] !== 'simctl') return undefined;
    if (args[1] === 'list' && args[2] === 'runtimes') return runtimesList;
    if (args[1] === 'list') return JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': devices } });
    if (args[1] === 'create') { devices = [...devices, { udid: created, name: args[2], state: 'Shutdown', isAvailable: true }]; return `${created}\n`; }
    if (args[1] === 'delete') { devices = devices.filter(device => device.udid !== args[2]); return ''; }
    return undefined;
  });
  const device = await f.hub.createSimulator({ deviceType: 'iPhone 17 Pro' });
  assert.deepEqual(f.commands.find(args => args[1] === 'create'), ['simctl', 'create', 'iPhone 17 Pro (Sim Stage)', 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', 'com.apple.CoreSimulator.SimRuntime.iOS-27-2']);
  assert.deepEqual([device.id, device.createdByHub], [created, true]);
  await assert.rejects(f.hub.deleteSimulator('sim-1'), /iPhone was not created by Sim Stage/);
  devices = devices.map(item => item.udid === 'sim-1' ? { ...item, state: 'Booted' } : item);
  await assert.rejects(f.hub.createSimulator({ cloneFrom: 'sim-1' }), /iPhone is booted, and Xcode clones only shut-down simulators/);
  const session = await f.hub.connect(created);
  // A viewer in another window followed the agent onto the new simulator.
  const viewer = new SessionRegistry(join(f.directory, 'registry'), process.ppid);
  await viewer.hold({ key: 'secret-key', deviceId: created, deviceName: 'iPhone 17 Pro (Sim Stage)' }, 'viewer-session');
  await assert.rejects(f.hub.deleteSimulator(created), /Another instance or tool still holds/);
  assert.equal(f.commands.some(args => args[1] === 'delete'), false);
  await viewer.release('secret-key', 'viewer-session');
  await f.hub.deleteSimulator(created);
  assert.ok(f.commands.some(args => args.join(' ') === `simctl delete ${created}`));
  assert.deepEqual(f.calls.filter(call => call.name === 'DeviceInteractionEndSession').map(call => call.args.interactionSessionKey), ['secret-key'], 'its shared session ends once, before deletion');
  assert.equal(await viewer.find('secret-key'), undefined);
  assert.equal((await f.hub.status()).sessions.some(item => item.id === session.id), false);
  assert.equal((await f.hub.status()).devices.some(item => item.id === created), false);
});


test('final native release excludes another server until it can start a fresh usable session', async (t) => {
  const f = await fixture(t);
  let key: string | undefined;
  let entered!: () => void, finish!: () => void;
  const ending = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let starts = 0;
  f.setToolHook(async (name, args) => {
    if (name === 'DeviceInteractionStartSession') {
      starts++;
      if (key) return inUse(key);
      key = String(args.sessionIdentifier);
      return { structuredContent: { interactionSessionKey: key } };
    }
    if (name === 'DeviceInteractionEndSession') { entered(); await gate; key = undefined; }
    if (name === 'DeviceInteractionSynthesize' && args.interactSessionKey !== key) {
      return { isError: true, content: [{ type: 'text', text: 'Session not found.' }] };
    }
    return undefined;
  });
  const first = await f.hub.connect('sim-1');
  const other = new AppleHub({ boundary: f.boundary, registry: new SessionRegistry(join(f.directory, 'registry')) });
  t.after(() => other.close());
  const disconnecting = f.hub.disconnect(first.id);
  await ending;
  const connecting = other.connect('sim-1');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(starts, 1, 'native join/start waits while the last holder ends its session');
  finish();
  await disconnecting;
  const next = await connecting;
  assert.equal(next.origin, 'new');
  assert.equal((await other.capture(next.id, { screenshot: 'never' })).session.id, next.id);
});

test('missing or corrupt holder bookkeeping cannot authorize ending a known foreign session', async (t) => {
  for (const corrupt of [false, true]) {
    const f = await fixture(t);
    f.setToolHook(async name => name === 'DeviceInteractionStartSession' ? inUse('External Tool') : undefined);
    const session = await f.hub.connect('sim-1', { takeOver: true });
    const file = join(f.directory, 'registry', 'sessions.json');
    if (corrupt) await writeFile(file, 'unreadable JSON');
    else await rm(file);
    if (corrupt) await assert.rejects(f.hub.disconnect(session.id), /JSON/);
    else await f.hub.disconnect(session.id);
    assert.equal(f.calls.some(call => call.name === 'DeviceInteractionEndSession'), false);
    if (corrupt) await rm(file);
  }
});

test('device_action refs use the public snapshot contract and selectors use the current hierarchy', async (t) => {
  const f = await fixture(t);
  await writeFile(f.hierarchyPath, settingsHierarchy);
  const session = await f.hub.connect('sim-1');
  const ref = session.observation.elements!.find(element => element.label === 'General')!.ref;
  const before = f.calls.length;
  assert.equal((await callHubTool(f.hub, 'device_action', { sessionId: session.id, action: { type: 'tap', element: { ref } } })).isError, true);
  assert.equal(f.calls.length, before);
  await writeFile(f.hierarchyPath, portrait);
  assert.equal((await callHubTool(f.hub, 'device_action', { sessionId: session.id, snapshot: session.observation.snapshot, action: { type: 'tap', element: { ref } } })).isError, true);
  assert.equal((await callHubTool(f.hub, 'simulator_click', { sessionId: session.id, snapshot: session.observation.snapshot, target: ref })).isError, true);
  assert.equal((await callHubTool(f.hub, 'device_action', { sessionId: session.id, action: { type: 'tap', element: { label: 'General' } } })).isError, true);
  assert.ok(f.calls.slice(before).every(call => call.args.interactionCommand === ''), 'rejected refs and removed selectors never send input');
});

test('connections return their initial observation and reused connections observe current orientation', async (t) => {
  const f = await fixture(t);
  const first = await f.hub.connect('sim-1');
  assert.equal(f.calls.filter(call => call.name === 'DeviceInteractionSynthesize').length, 1);
  assert.deepEqual(first.observation.coordinateSpace, { width: 440, height: 956 });
  await writeFile(f.hierarchyPath, landscape);
  await writeFile(f.screenshotPath, png(2868, 1320));
  const reused = await f.hub.connect('sim-1');
  assert.equal(reused.id, first.id);
  assert.equal(reused.origin, 'this-server');
  assert.deepEqual(reused.observation.coordinateSpace, { width: 956, height: 440 });
  assert.notEqual(reused.observation.snapshot, first.observation.snapshot);
});

test('native bridge settling replaces screenshot polling, including continuously animated screens', async (t) => {
  for (const quiet of [true, false]) {
    const video = new SimulatorVideo();
    let waits = 0;
    video.waitForIdle = () => { waits++; return Promise.resolve(quiet); };
    const f = await fixture(t, 60_000, video);
    const session = await f.hub.connect('sim-1');
    const before = f.calls.length;
    await f.hub.action(session.id, { type: 'tap', x: 10, y: 20 });
    assert.equal(waits, 1);
    assert.equal(f.commands.some(args => args.includes('screenshot') || args.includes('appearance')), false);
    assert.deepEqual(f.calls.slice(before).map(call => call.args.interactionCommand), ['t 10 20', '']);
  }
});

test('motion during a read and stale app identity invalidate only the observation', async t => {
  const video = new SimulatorVideo();
  const f = await fixture(t, 60_000, video);
  const session = await f.hub.connect('sim-1');
  let reads = 0;
  video.waitForIdle = () => Promise.resolve(reads > 0);
  video.watchFrames = () => () => reads === 2;
  f.setToolHook(async name => {
    if (name === 'DeviceInteractionSynthesize') {
      ++reads;
      const app = reads === 1 ? 'dev.example' : 'com.apple.Preferences';
      await writeFile(f.hierarchyPath, 'Application bundle identifier: ' + app + '\n' + portrait + "\n  Button, {{10, 20}, {80, 40}}, label: 'Screen " + reads + "', hitPoint: {50, 40}");
    }
    return undefined;
  });
  const capture = await f.hub.action(session.id, { type: 'openSettings' });
  assert.equal(capture.settled, true);
  assert.equal(capture.bundleId, 'com.apple.Preferences');
  assert.equal(capture.elements?.[0]?.label, 'Screen 3');
  assert.equal(f.commands.filter(c => c[1] === 'launch').length, 1);
});


test('connecting while the initial observation is pending shares its single result', async (t) => {
  const f = await fixture(t);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.setToolHook(async name => {
    if (name === 'DeviceInteractionSynthesize') { entered(); await gate; }
    return undefined;
  });
  const connecting = f.hub.connect('sim-1');
  await started;
  const joining = f.hub.connect('sim-1');
  release();
  const [first, second] = await Promise.all([connecting, joining]);
  assert.equal(second, first);
  assert.equal(f.calls.filter(call => call.name === 'DeviceInteractionSynthesize').length, 1);
});


test('failed holder persistence cleans up only the session created inside its excluded transition', async (t) => {
  for (const key of [undefined, 'Sim Stage ABCDEF12', 'External Tool']) {
    const f = await fixture(t);
    const failure = join(f.directory, 'registry', 'sessions.json');
    f.setToolHook(async name => {
      if (name !== 'DeviceInteractionStartSession') return undefined;
      // The native start succeeded, but the holder file cannot be published.
      await mkdir(failure);
      return key ? inUse(key) : undefined;
    });
    await assert.rejects(f.hub.connect('sim-1', { takeOver: true, share: true }), /EISDIR|ENOTDIR|directory/i);
    assert.equal(f.calls.some(call => call.name === 'DeviceInteractionSynthesize'), false);
    assert.deepEqual(f.calls.filter(call => call.name === 'DeviceInteractionEndSession').map(call => call.args.interactionSessionKey), key ? [] : ['secret-key']);
    assert.deepEqual((await f.hub.status()).sessions, []);
  }
});

test('acknowledged simulator taps skip only the discarded observation and preserve fresh ref validation', async t => {
  const video = new SimulatorVideo();
  const taps: unknown[][] = [];
  video.tap = (...args) => { taps.push(args); return Promise.resolve(); };
  video.waitForIdle = () => Promise.resolve(true);
  const f = await fixture(t, 60_000, video);
  await writeFile(f.hierarchyPath, portrait + "\n  Button, {{10, 20}, {80, 40}}, label: 'Advance', identifier: 'advance', hitPoint: {50, 40}");
  const session = await f.hub.connect('sim-1');
  const before = f.calls.length;
  await f.hub.action(session.id, { type: 'tap', x: 10, y: 20 });
  assert.deepEqual(f.calls.slice(before).map(call => call.args.interactionCommand), ['']);
  assert.deepEqual(taps[0], [session.id, 10 / 440, 20 / 956, undefined, undefined]);
  const capture = await f.hub.capture(session.id);
  const ref = capture.elements!.find(element => element.label === 'Advance')!.ref;
  const start = f.calls.length;
  await f.hub.action(session.id, { type: 'tap', element: { ref } }, { snapshot: capture.snapshot });
  assert.deepEqual(f.calls.slice(start).map(call => call.args.interactionCommand), ['', ''], 'validation and final snapshot remain fresh');
  await writeFile(f.hierarchyPath, portrait);
  await assert.rejects(f.hub.action(session.id, { type: 'tap', element: { ref } }, { snapshot: capture.snapshot }), /stale/);
  assert.equal(taps.length, 2, 'stale refs cannot deliver input');
  const noSettle = f.calls.length;
  await f.hub.action(session.id, { type: 'tap', x: 10, y: 20 }, { settle: false });
  assert.deepEqual(f.calls.slice(noSettle).map(call => call.args.interactionCommand), ['t 10 20']);
  for (const action of [{ type: 'type', text: 'Hi' }, { type: 'launchApp', bundleId: 'dev.example' }] as const) {
    const start = f.calls.length;
    await f.hub.action(session.id, action);
    assert.equal(f.calls.length - start, action.type === 'type' ? 3 : 1, 'typing checks secure fields before bridge input and launch needs just the final observation');
  }
  video.tap = () => Promise.reject(new Error('Delivery failed'));
  const failed = f.calls.length;
  await assert.rejects(f.hub.action(session.id, { type: 'tap', x: 10, y: 20 }), /Delivery failed/);
  assert.equal(f.calls.length, failed, 'uncertain input is never replayed through the bridge');
});

test('background refresh reuses only a fresh quiet action observation and keeps explicit captures fresh', async t => {
  const video = new SimulatorVideo();
  let quiet = true;
  video.waitForIdle = () => Promise.resolve(quiet);
  video.input = async () => {};
  const f = await fixture(t, 60_000, video);
  const session = await f.hub.connect('sim-1');
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const action = () => f.hub.action(session.id, { type: 'tap', x: 10, y: 20 }, { resolution: 'full' });
  const final = await action();
  const before = f.calls.length;
  const reused = await f.hub.capture(session.id, { background: true, resolution: 'full' });
  assert.equal(f.calls.length, before);
  assert.equal(reused.capturedAt, final.capturedAt, 'reuse preserves observation time');
  assert.deepEqual(reused.elements, final.elements);
  await f.hub.capture(session.id, { resolution: 'full' });
  assert.equal(f.calls.length, before + 1);
  await f.hub.capture(session.id, { background: true });
  assert.equal(f.calls.length, before + 2, 'explicit observation invalidates reuse');
  await action();
  const expired = f.calls.length;
  now += 1001;
  await f.hub.capture(session.id, { background: true });
  assert.equal(f.calls.length, expired + 1);
  quiet = false;
  await action();
  const animated = f.calls.length;
  await f.hub.capture(session.id, { background: true });
  assert.equal(f.calls.length, animated + 1, 'a timed out animation cannot seed the cache');
  quiet = true;
  await action();
  await f.hub.input(session.id, [{ type: 'home', dt: 0 }]);
  const changed = f.calls.length;
  await f.hub.capture(session.id, { background: true });
  assert.equal(f.calls.length, changed + 1, 'viewer input invalidates reuse');
  let interrupt = true;
  f.setToolHook(async (name, args) => {
    if (interrupt && name === 'DeviceInteractionSynthesize' && args.interactionCommand === '') {
      interrupt = false;
      await f.hub.input(session.id, [{ type: 'home', dt: 0 }]);
    }
    return undefined;
  });
  await action();
  const raced = f.calls.length;
  await f.hub.capture(session.id, { background: true });
  assert.equal(f.calls.length, raced + 1, 'input during the final observation prevents reuse');

});

test('damage-only observers settle actions without video and release with the session', async t => {
  const f = await fixture(t);
  let attached = 0, waits = 0, stopped = 0;
  Reflect.set(f.hub, 'observer', {
    start: async () => { attached++; },
    restart: async () => { attached++; },
    waitForIdle: () => { waits++; return Promise.resolve(false); },
    closeSession: async () => { stopped++; },
    close: async () => {},
  });
  const session = await f.hub.connect('sim-1');
  const result = await f.hub.action(session.id, { type: 'tap', x: 10, y: 20 });
  assert.equal(attached, 1);
  assert.equal(waits, 1);
  assert.ok(result.snapshot, 'a timed out animation still gets a final fresh snapshot');
  assert.equal(result.settled, false);
  assert.equal(f.commands.some(args => args.includes('screenshot')), false);
  await f.hub.disconnect(session.id);
  assert.equal(stopped, 1);

});

test('known simulators connect without physical discovery but still revalidate availability', async t => {
  const f = await fixture(t);
  await f.hub.status();
  let physical = 0;
  f.setCommandHook(async args => {
    if (args[0] === 'devicectl' && args.includes('list')) { physical++; throw new Error('Physical discovery stalled'); }
    return undefined;
  });
  const session = await f.hub.connect('sim-1');
  assert.equal(physical, 0);
  await f.hub.disconnect(session.id);
  f.setCommandHook(async args => {
    if (args[0] === 'simctl' && args.includes('list')) return JSON.stringify({ devices: {} });
    return undefined;
  });
  await assert.rejects(f.hub.connect('sim-1'), /not in the local device list/);
  const lastStart = f.calls.filter(call => call.name === 'DeviceInteractionStartSession');
  assert.equal(lastStart.length, 1, 'deleted simulators cannot use remembered identity to start a session');
});

test('concurrent status calls share in-flight discovery and later calls discover again', async t => {
  const f = await fixture(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.setCommandHook(async args => { if (args.includes('list')) await gate; return undefined; });
  const first = f.hub.status(), second = f.hub.status();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  assert.equal(f.commands.filter(args => args[0] === 'simctl').length, 1);
  assert.equal(f.commands.filter(args => args[0] === 'devicectl').length, 1);
  f.setCommandHook(undefined);
  await f.hub.status();
  assert.equal(f.commands.filter(args => args[0] === 'simctl').length, 2);
  assert.equal(f.commands.filter(args => args[0] === 'devicectl').length, 2);

});

for (const failure of ['helper exited', 'observer error', 'settling timeout']) test(`observer ${failure} falls back after input without replaying it`, async t => {
  const f = await fixture(t);
  Reflect.set(f.hub, 'observer', {
    start: async () => {}, restart: async () => {},
    waitForIdle: () => Promise.reject(new Error(failure)),
    closeSession: async () => {}, close: async () => {},
  });
  const session = await f.hub.connect('sim-1');
  const before = f.calls.length;
  const result = await f.hub.action(session.id, { type: 'tap', x: 10, y: 20 });
  assert.ok(result.snapshot);
  assert.equal(f.commands.filter(args => args.includes('screenshot')).length, 2);
  assert.deepEqual(f.calls.slice(before).map(call => call.args.interactionCommand), ['t 10 20', '']);
});

for (const staleFinishesFirst of [true, false]) test(`creation bypasses pending discovery (${staleFinishesFirst ? 'old' : 'new'} snapshot completes first)`, async t => {
  const f = await fixture(t);
  const created = '6F0C1B2A-0000-4000-8000-000000000001';
  const queries: Array<(value: string) => void> = [];
  let freshStarted!: () => void;
  const fresh = new Promise<void>(resolve => { freshStarted = resolve; });
  f.setCommandHook(async args => {
    if (args[0] !== 'simctl') return undefined;
    if (args[1] === 'list' && args[2] === 'runtimes') return runtimesList;
    if (args[1] === 'create') return created;
    if (args[1] === 'list') return new Promise<string>(resolve => {
      queries.push(resolve);
      if (queries.length === 2) freshStarted();
    });
    return undefined;
  });
  const oldStatus = f.hub.status();
  const creating = f.hub.createSimulator({ deviceType: 'iPhone 17 Pro' });
  await fresh;
  if (staleFinishesFirst) {
    queries[0]!(simulatorList);
    await oldStatus;
  }
  const joined = f.hub.status();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queries.length, 2, 'old completion must not clear the fresh in-flight query');
  queries[1]!(JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [simulator, { ...simulator, udid: created }] } }));
  const device = await creating;
  assert.deepEqual([device.id, device.createdByHub], [created, true]);
  assert.ok((await joined).devices.some(device => device.id === created));
  if (!staleFinishesFirst) { queries[0]!(simulatorList); await oldStatus; }
  assert.ok((Reflect.get(f.hub, 'knownSimulatorIds') as Set<string>).has(created), 'late old results must not overwrite fresh identities');
});

test('status reports mixed live/dead holders and creators and degrades gracefully on unreadable registry', async t => {
  const f = await fixture(t);
  const registryDir = join(f.directory, 'registry');
  const other = new SessionRegistry(registryDir, process.ppid, { label: 'Other Live' });
  const dead = new SessionRegistry(registryDir, crashedPid, { label: 'Crashed' });
  const abandonedId = 'sim-abandoned';
  f.setCommandHook(async args => {
    if (args[0] === 'simctl' && args[1] === 'list') {
      return JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
        simulator,
        { ...simulator, udid: abandonedId, name: 'Old iPhone' },
      ] } });
    }
    return undefined;
  });
  await f.registry.markCreated('sim-1');
  await dead.markCreated(abandonedId);
  await other.hold({ key: 'Sim Stage 01020304', deviceId: 'sim-1', deviceName: 'iPhone' }, 'live-other');
  await dead.hold({ key: 'Sim Stage 01020304', deviceId: 'sim-1', deviceName: 'iPhone' }, 'dead-other');
  await dead.hold({ key: 'Sim Stage DEADBEEF', deviceId: abandonedId, deviceName: 'Old iPhone' }, 'dead-only');

  const state = await f.hub.status();
  assert.deepEqual(state.warnings, []);
  const owned = state.devices.find(device => device.id === 'sim-1');
  const abandoned = state.devices.find(device => device.id === abandonedId);
  assert.equal(owned?.ownedByInstance, true);
  assert.equal(owned?.abandoned, false);
  assert.equal(abandoned?.createdByHub, true);
  assert.equal(abandoned?.ownedByInstance, false);
  assert.equal(abandoned?.abandoned, true);
  assert.deepEqual(state.elsewhere, [{ deviceId: 'sim-1', deviceName: 'iPhone', holders: 1, owners: [other.instance] }]);

  await writeFile(join(registryDir, 'sessions.json'), 'corrupt JSON');
  const degraded = await f.hub.status();
  assert.equal(degraded.devices.length, 3);
  assert.equal(degraded.devices.find(device => device.id === 'sim-1')?.createdByHub, undefined);
  assert.deepEqual(degraded.elsewhere, []);
  assert.ok(degraded.warnings.some(warning => warning.includes('Simulator ownership records could not be read')));
});
