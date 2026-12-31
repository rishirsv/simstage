import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';
import { DeviceOperations } from '../src/device-ops.js';
import { fileChunkBytes } from '../src/device-ops-shared.js';
import type { Session } from '../src/shared.js';

function session(): Session {
  return {
    id: crypto.randomUUID(), accessibilityEnabled: true,
    device: { id: crypto.randomUUID(), kind: 'simulator', name: 'Demo', platform: 'iOS', runtime: '27.3', state: 'Booted', available: true },
  };
}

test('an app link can only dispatch to a specific iOS simulator, with no credentials or local files', async () => {
  const ops = new DeviceOperations(), target = session();
  const calls: string[][] = [];
  const command = async (args: string[]) => { calls.push(args); return ''; };
  const link = { type: 'openURL', url: 'sample://preferences' } as const;
  for (const url of ['javascript:alert(1)', 'file:///tmp/private', 'https://user:password@example.org/', 'relative']) {
    await assert.rejects(ops.run(target, { ...link, url }, command));
  }
  for (const device of [{ kind: 'device' as const }, { platform: 'tvOS' }, { id: 'booted' }]) {
    await assert.rejects(ops.run({ ...target, device: { ...target.device, ...device } }, link, command));
  }
  await ops.run(target, link, command);
  assert.deepEqual(calls, [['simctl', 'openurl', target.device.id, link.url]]);
});

test('a photo larger than one preview request reaches only the original simulator, once and intact', async () => {
  const ops = new DeviceOperations(), target = session();
  const image = Buffer.concat([Buffer.alloc(fileChunkBytes, 123), Buffer.from('tail')]);
  const first = {
    type: 'import', transfer: crypto.randomUUID(), name: 'Demo image.png', size: image.length,
    offset: 0, data: image.subarray(0, fileChunkBytes).toString('base64'),
  } as const;
  const last = { ...first, offset: fileChunkBytes, data: image.subarray(fileChunkBytes).toString('base64') };
  const sent: string[] = [];
  const command = async (args: string[]) => {
    assert.deepEqual(args.slice(0, 3), ['simctl', 'addmedia', target.device.id]);
    assert.deepEqual(await readFile(args[3]), image);
    sent.push(args[3]);
    return '';
  };
  assert.equal((await ops.run(target, first, command)).received, fileChunkBytes);
  await ops.run(session(), { type: 'cancel', transfer: first.transfer }, command);
  await ops.run(target, { type: 'cancel', transfer: crypto.randomUUID() }, command);
  await assert.rejects(ops.run(session(), last, command), /no longer active/);
  await assert.rejects(ops.run(target, { ...first, transfer: crypto.randomUUID() }, command), /Another file/);
  assert.equal(sent.length, 0);
  assert.equal((await ops.run(target, last, command)).received, image.length);
  assert.equal(sent.length, 1);
  await assert.rejects(stat(sent[0]), { code: 'ENOENT' });
  await assert.rejects(ops.run(target, last, command), /no longer active/);
});

test('bad names, wrong build types and incomplete transfers cannot publish a file', async () => {
  const ops = new DeviceOperations(), target = session();
  const first = { type: 'import', transfer: crypto.randomUUID(), name: 'Photo.png', size: 2, offset: 0, data: 'QQ==' } as const;
  let writes = 0;
  const command = async () => { writes++; return ''; };
  for (const name of ['../outside.png', 'directory/file.jpg', '.hidden', 'device.ipa', 'bundle.app']) {
    await assert.rejects(ops.run(target, { ...first, name, size: 1 }, command));
  }
  await ops.run(target, first, command);
  await assert.rejects(ops.run(target, first, command), /out of order/);
  await ops.run(target, first, command);
  await ops.run(target, { type: 'cancel', transfer: first.transfer }, command);
  await assert.rejects(ops.run(target, { ...first, offset: 1 }, command), /no longer active/);
  await ops.run(target, first, command);
  await ops.restore(target, command);
  await assert.rejects(ops.run(target, { ...first, offset: 1 }, command), /no longer active/);
  assert.equal(writes, 0);
});

test('an on-screen keyboard already restored by Xcode needs no second write', async () => {
  const target = session(), writes: string[] = [];
  const ops = new DeviceOperations(async (_id, action) => { writes.push(action); return { ok: true }; });
  const command = async (args: string[]) => args.includes('-g') ? 'GSEventHardwareKeyboardAttached 0' : 'Current Status Bar Overrides:\n===';
  const hide = { type: 'set', control: 'keyboard', enabled: false } as const;
  await ops.run(target, hide, command);
  const restored = await ops.run(target, { ...hide, enabled: true }, command);
  assert.equal(restored.controls?.keyboard?.enabled, true);
  assert.equal(restored.changed, false);
  assert.deepEqual(writes, ['hide-keyboard']);

  await ops.run(target, hide, command);
  await assert.rejects(ops.run(target, hide, command), /changed outside/);
  assert.deepEqual(writes, ['hide-keyboard', 'hide-keyboard']);
});

test('restore leaves a pre-existing status bar and external volume changes alone', async () => {
  const ops = new DeviceOperations(), target = session();
  let volume = '39';
  const writes: string[][] = [];
  const command = async (args: string[]) => {
    if (args[3] === 'list') return 'Current Status Bar Overrides:\n=============================\nTime: 10:00';
    if (args[4] === '-g') return `com.apple.springboard.volumestate ${volume}`;
    writes.push(args);
    return '';
  };
  const controls = await ops.run(target, { type: 'controls' }, command);
  assert.ok(controls.controls?.statusBar?.locked);
  await assert.rejects(ops.run(target, { type: 'set', control: 'statusBar', enabled: true }, command));
  await ops.run(target, { type: 'set', control: 'mute', enabled: true }, command);
  volume = '72';
  const refreshed = await ops.run(target, { type: 'controls' }, command);
  assert.equal(refreshed.controls?.mute?.enabled, false);
  assert.equal(refreshed.changed, false);
  await ops.restore(target, command);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 7), ['simctl', 'spawn', target.device.id, 'notifyutil', '-s', 'com.apple.springboard.volumestate', '0']);
});

test('manual restore reports failed settings and keeps only those changes for the next explicit restore', async () => {
  const ops = new DeviceOperations(), target = session();
  const volume = 'com.apple.springboard.volumestate', slow = 'com.apple.UIKit.SimulatorSlowMotionAnimationState';
  const initial = { [volume]: '42', [slow]: '0' };
  let snapshot = initial, fail = false;
  const writes: string[][] = [];
  const command = async (args: string[]) => {
    if (args[3] === 'list') return 'Current Status Bar Overrides:\n===';
    if (args[4] === '-g') return `${volume} ${snapshot[volume]}\n${slow} ${snapshot[slow]}`;
    if (fail && args[5] === volume) throw new Error('unavailable');
    writes.push(args.slice(5, 7));
    return '';
  };
  await ops.run(target, { type: 'set', control: 'mute', enabled: true }, command);
  await ops.run(target, { type: 'set', control: 'slow', enabled: true }, command);
  snapshot = { [volume]: '0', [slow]: '1' };
  fail = true;
  await assert.rejects(ops.run(target, { type: 'restore' }, command), /Mute sound/);
  fail = false;
  await ops.restore(target, command);
  assert.deepEqual(writes, [[volume, '0'], [slow, '1'], [slow, '0'], [volume, '42']]);
});
