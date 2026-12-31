import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppleHub, type AppleBoundary } from "../src/apple.js";
import { SessionRegistry } from "../src/session-registry.js";

const LIVE_OTHER_PID = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
const DEAD_PID_BASE = 950_000;
const OLD_BOOT = "00000000-0000-4000-8000-000000000001";
const simId = (i: number) => `30000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

async function bench(name: string, warmup: number, n: number, detail: string, fn: () => Promise<void>) {
  for (let i = 0; i < warmup; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < n; i++) { const t0 = performance.now(); await fn(); times.push(performance.now() - t0); }
  times.sort((a, b) => a - b);
  const mean = times.reduce((a, b) => a + b, 0) / n;
  console.log(`${name.padEnd(26)} n=${String(n).padStart(2)}  p50=${pct(times, 50).toFixed(2).padStart(6)} ms/op  p95=${pct(times, 95).toFixed(2).padStart(6)} ms/op  ops/s=${(1000 / mean).toFixed(1).padStart(7)}  (${detail})`);
}

async function seed(dir: string, boot: string, own: SessionRegistry, createdN: number, liveS: number, deadS: number, liveP: number, deadP: number) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const created: string[] = [], since = "2026-01-01T00:00:00.000Z";
  const creators: Record<string, { instance: typeof own.instance; pid: number; boot: string }> = {};
  const sessions: Record<string, unknown> = {}, previews: Record<string, unknown> = {};
  const other = { id: "other-live-instance", label: "Other Live" };
  let healthy = 0, abandoned = 0;
  for (let i = 0; i < createdN; i++) {
    const id = simId(i);
    created.push(id);
    if (i === 0 || (i >= 5 && i % 10 === 0)) { creators[id] = { instance: own.instance, pid: process.pid, boot }; healthy++; }
    else if (i === 1 || (i >= 5 && i % 10 === 1)) { creators[id] = { instance: other, pid: LIVE_OTHER_PID, boot }; healthy++; }
    else if (i === 2 || (i >= 5 && i % 10 < 6)) { creators[id] = { instance: { id: `dead-${i % 40}`, label: `Dead ${i % 40}` }, pid: DEAD_PID_BASE + (i % 40), boot }; abandoned++; }
    else if (i === 3 || (i >= 5 && i % 10 < 9)) { creators[id] = { instance: { id: `old-${i % 20}`, label: `Old ${i % 20}` }, pid: process.pid, boot: OLD_BOOT }; abandoned++; }
    else abandoned++;
  }
  for (let i = 0; i < liveS; i++) {
    const key = `Sim Stage ${i.toString(16).toUpperCase().padStart(8, "0")}`;
    sessions[key] = { key, deviceId: simId(10_000 + i), deviceName: `Live ${i}`, holders: [
      { pid: LIVE_OTHER_PID, sessionId: `live-${i}`, since, instance: { id: `holder-${i}`, label: `Holder ${i}` } },
      ...(i % 3 === 0 ? [{ pid: DEAD_PID_BASE + 500 + i, sessionId: `stale-${i}`, since, instance: { id: `stale-${i}`, label: `Stale ${i}` } }] : []),
    ] };
  }
  for (let i = 0; i < deadS; i++) {
    const key = `Sim Stage C${i.toString(16).toUpperCase().padStart(7, "0")}`;
    sessions[key] = { key, deviceId: simId(20_000 + i), deviceName: `Dead ${i}`, holders: [{ pid: DEAD_PID_BASE + 1000 + i, sessionId: `dead-${i}`, since }] };
  }
  for (let i = 0; i < liveP; i++) previews[`/tmp/ws-live-${i}`] = { workspacePath: `/tmp/ws-live-${i}`, instance: { id: `p-${i}`, label: `P ${i}` }, pid: LIVE_OTHER_PID, url: `http://127.0.0.1:${41000 + i}`, version: "0.1.6" };
  for (let i = 0; i < deadP; i++) previews[`/tmp/ws-dead-${i}`] = { workspacePath: `/tmp/ws-dead-${i}`, instance: { id: `dp-${i}`, label: `DP ${i}` }, pid: DEAD_PID_BASE + 2000 + i, url: `http://127.0.0.1:${42000 + i}`, version: "0.1.6" };
  const file = join(dir, "sessions.json");
  await writeFile(file, JSON.stringify({ boot, sessions, created, creators, previews, focus: { deviceId: simId(0), at: since } }), { mode: 0o600 });
  return { bytes: (await stat(file)).size, healthy, abandoned };
}

const simJson = JSON.stringify({
  devices: { "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [0, 1, 2, 3, 4].map(i => ({ udid: simId(i), name: `iPhone #${i}`, state: "Shutdown", isAvailable: true })) },
  runtimes: [],
});
const physJson = JSON.stringify({ result: { devices: [] } });
const boundary: AppleBoundary = {
  async command(args) {
    if (args[0] === "simctl") return simJson;
    const idx = args.indexOf("--json-output");
    if (idx >= 0) await writeFile(args[idx + 1]!, physJson);
    return "";
  },
  async tool() { return { structuredContent: {} }; },
  async close() {},
};

const root = await mkdtemp(join(tmpdir(), "sim-stage-bench-status-"));
try {
  const probe = join(root, "probe");
  await new SessionRegistry(probe).markCreated("probe");
  const boot = (JSON.parse(await readFile(join(probe, "sessions.json"), "utf8")) as { boot: string }).boot;
  console.log(`AppleHub.status() Registry Snapshot Benchmark (${process.platform}/${process.arch})`);

  for (const c of [
    { name: "hub.status.small_10", created: 10, liveS: 2, deadS: 2, liveP: 2, deadP: 2, w: 5, n: 40 },
    { name: "hub.status.large_1000", created: 1000, liveS: 10, deadS: 40, liveP: 10, deadP: 40, w: 3, n: 20 },
    { name: "hub.status.huge_2500", created: 2500, liveS: 20, deadS: 80, liveP: 20, deadP: 80, w: 2, n: 15 },
  ]) {
    const dir = join(root, c.name);
    const registry = new SessionRegistry(dir);
    const meta = await seed(dir, boot, registry, c.created, c.liveS, c.deadS, c.liveP, c.deadP);
    const hub = new AppleHub({ boundary, registry });
    try {
      await bench(c.name, c.w, c.n, `${c.created} created (${meta.healthy} healthy, ${meta.abandoned} abandoned), ${c.liveS + c.deadS} sess, ${(meta.bytes / 1024).toFixed(1)} KB`, async () => {
        const state = await hub.status();
        assert.deepEqual(state.warnings, []);
        assert.equal(state.devices.length, 5);
        assert.equal(state.devices[0]?.ownedByInstance, true);
        assert.equal(state.devices[0]?.abandoned, false);
        assert.equal(state.devices[1]?.ownedByInstance, false);
        assert.equal(state.devices[1]?.abandoned, false);
        assert.equal(state.devices[2]?.abandoned, true);
        assert.equal(state.devices[3]?.abandoned, true);
        assert.equal(state.devices[4]?.abandoned, true);
        assert.equal(state.elsewhere?.length, c.liveS);
        assert.equal(state.elsewhere?.[0]?.holders, 1);
      });
    } finally { await hub.close(); }
  }

  const corruptDir = join(root, "corrupt");
  await mkdir(corruptDir, { recursive: true, mode: 0o700 });
  await writeFile(join(corruptDir, "sessions.json"), "broken JSON");
  const degradedHub = new AppleHub({ boundary, registry: new SessionRegistry(corruptDir) });
  try {
    const degraded = await degradedHub.status();
    assert.equal(degraded.devices.length, 5);
    assert.deepEqual(degraded.elsewhere, []);
    assert.ok(degraded.warnings.some(w => w.includes("Simulator ownership records could not be read")));
  } finally { await degradedHub.close(); }
  console.log("All status & degradation checks passed.");
} finally {
  await rm(root, { recursive: true, force: true });
}
