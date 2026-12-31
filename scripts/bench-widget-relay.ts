// Run unchanged on both revisions with bun scripts/bench-widget-relay.ts.
// --startup measures keyframe receipt through the MCP handler with a synthetic helper.
// --playback measures the player's draw scheduling under simulated decoder and refresh timings.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { callHubTool, type Hub } from "../src/mcp.js";
import { SimulatorVideo, type VideoBatch } from "../src/video.js";
import { SimulatorVideoPlayer, type SimulatorVideoFrame, type VideoMilestone } from "../src/video-player.js";
import { decodeBase64 } from "../src/viewer-controller.js";

const { values } = parseArgs({ options: { startup: { type: "boolean" }, playback: { type: "boolean" } } });
const sessionId = "16764887-9da3-43ed-85d4-a372838d5a70";
const prefix = Buffer.from("000000014001aa00000001420101016000000300b00000030000030096000000014401bb000000012601cc", "hex");
const key = Buffer.alloc(36 * 1024, 0x55);
key.set(prefix);
const delta = Buffer.alloc(10 * 1024, 0x55);
delta.set([0, 0, 1, 2, 1, 0xcc]);
function distribution(xs: number[]) {
  assert(xs.length && xs.every(Number.isFinite));
  const sorted = xs.sort((a, b) => a - b);
  const p = (q: number) => Number(sorted[Math.ceil(sorted.length * q) - 1]!.toFixed(2));
  return { n: xs.length, p50: p(.5), p95: p(.95), max: p(1) };
}

async function startup(rtt: number, encode: number, count: number) {
  // Use the native helper's actual pipe protocol. The child emits one synthetic
  // HEVC keyframe after a delay and waits for shutdown, without using Xcode.
  const video = new SimulatorVideo({ launch: () => spawn(process.execPath, ["-e", `
    process.stdin.resume();
    setTimeout(() => {
      const packet = Buffer.alloc(20 + ${key.length}, 0x55);
      packet.writeUInt32BE(packet.length - 4, 0);
      packet.writeBigUInt64BE(1n, 4);
      packet.writeBigUInt64BE(BigInt(Date.now()), 12);
      packet.set([${[...prefix]}], 20);
      process.stdout.write(packet);
    }, ${encode});
  `]) });
  const hub = {
    stream: (s, format, size) => video.stream(s, "fixture", format, size),
    streamRead: (s, id, recover) => video.read(s, id, recover),
    streamStop: async (s, id) => video.stop(s, id),
  } as Hub;
  const times: number[] = [], ages: number[] = [], requests: number[] = [], bytes: number[] = [];
  try {
    for (let i = 0; i <= count; i++) {
      let calls = 0, size = 0;
      async function call(name: string, args: object) {
        if (rtt) await wait(rtt / 2);
        const result = await callHubTool(hub, name, { sessionId, ...args });
        if (rtt) await wait(rtt / 2);
        assert(!result.isError, JSON.stringify(result.content));
        calls++;
        size += Buffer.byteLength(JSON.stringify(result));
        return result;
      }
      const start = performance.now();
      let result = await call("device_stream", { codec: "hevc", maxDimension: 1216, initialBatch: true });
      const streamId = result.structuredContent!.streamId as string;
      assert(streamId);
      let sequence = 0;
      for (;;) {
        const batch = result._meta?.["sim-stage/video"] as VideoBatch | undefined;
        if (batch) {
          assert.equal(batch.streamId, streamId);
          assert.equal(batch.sequence, sequence++);
          if (batch.frames.length) {
            assert.equal(batch.frames.length, 1);
            const frame = batch.frames[0]!;
            assert.equal(frame.id, 1);
            assert.equal(Buffer.compare(decodeBase64(frame.data), key), 0);
            if (i) {
              times.push(performance.now() - start);
              ages.push(Date.now() - frame.capturedAtUnixMs);
              requests.push(calls);
              bytes.push(size);
            }
            break;
          }
        }
        assert(calls < 8, "No keyframe");
        result = await call("device_stream_read", { streamId });
      }
      await hub.streamStop(sessionId, streamId);
    }
  } finally { await video.close(); }
  return { rtt, encode, openMs: distribution(times), ageMs: distribution(ages), calls: distribution(requests), replyBytes: distribution(bytes) };
}

// Replay a fixed 60 fps frame trace through the shipping player. Hardware
// callbacks and refresh boundaries use a deterministic clock for comparable runs.
async function playback(rtt: number, hz: number, desynchronized: boolean) {
  let now = 0, next = 0, refresh = 0, closes = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  const events: VideoMilestone[] = [], queue: number[] = [];
  let output!: VideoDecoderInit["output"], send!: (frames: SimulatorVideoFrame[]) => void;
  class Decoder {
    state = "unconfigured";
    decodeQueueSize = 0;
    constructor(init: VideoDecoderInit) { output = init.output; }
    configure() { this.state = "configured"; }
    decode(chunk: EncodedVideoChunk) { queue.push(chunk.timestamp); }
    close() { this.state = "closed"; }
  }
  const globals = {
    performance: { now: () => now },
    VideoDecoder: Decoder,
    EncodedVideoChunk: class { constructor(chunk: EncodedVideoChunkInit) { Object.assign(this, chunk); } },
    requestAnimationFrame: (fn: FrameRequestCallback) => { callbacks.set(++next, fn); return next; },
    cancelAnimationFrame: (id: number) => callbacks.delete(id),
  };
  const previous = Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true });
  function advance(target: number) {
    assert(target >= now);
    while (refresh <= target) {
      now = refresh;
      refresh += 1000 / hz;
      const paints = [...callbacks.values()];
      callbacks.clear();
      for (const paint of paints) paint(now);
    }
    now = target;
  }
  const canvas = { getContext: () => ({ getContextAttributes: () => ({ desynchronized }), drawImage() {} }) } as unknown as HTMLCanvasElement;
  const stream = { sessionId, format: "hevc" as const, codec: "hev1.1.6.L150.B0", fps: 60, url: "" };
  let failure: Error | undefined;
  const player = new SimulatorVideoPlayer(canvas, stream, () => {}, error => { failure = error; }, {
    read: () => new Promise(resolve => { send = resolve; }), stop() {},
  }, event => events.push(event));
  try {
    player.start();
    let id = 0, serverTime = 0;
    const frames = 360;
    while (id < frames) {
      const batch: SimulatorVideoFrame[] = [];
      serverTime = Math.max(serverTime, id * 1000 / 60);
      while (id < frames && id * 1000 / 60 <= serverTime) {
        const capture = id * 1000 / 60;
        batch.push({ data: id ? delta : key, id: ++id, capturedAtUnixMs: Math.round(capture), ageMs: serverTime - capture + rtt });
      }
      advance(serverTime + rtt / 2);
      send(batch);
      await Promise.resolve();
      if (failure) throw failure;
      assert.equal(queue.length, batch.length, "Each dependency must reach the decoder");
      for (const timestamp of queue.splice(0)) {
        advance(now + .4);
        output({ timestamp, displayWidth: 558, displayHeight: 1216, close: () => { closes++; } } as VideoFrame);
      }
      serverTime += rtt;
    }
    advance(now + 100);
    const draws = events.filter(e => e.phase === "draw");
    const coalesced = events.filter(e => e.phase === "coalesced").length;
    assert.equal(draws.at(-1)?.id, frames);
    assert.equal(closes, frames);
    assert.equal(draws.length + coalesced, frames);
    const stalls = draws.filter((event, i) => i > 0 && event.at - draws[i - 1]!.at > 100).length;
    return { rtt, hz, desynchronized, frames, drawAgeBoundMs: distribution(draws.map(e => e.ageMs)), coalesced, stalls };
  } finally {
    player.stop();
    for (const [name, old] of previous) {
      if (old) Object.defineProperty(globalThis, name, old);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

if (values.startup || !values.playback) {
  for (const [rtt, delay, count] of [[0, 5, 18], [8, 55, 18], [60, 55, 12], [140, 55, 10], [60, 295, 6]] as const) {
    console.log(JSON.stringify(await startup(rtt, delay, count)));
  }
}
if (values.playback || !values.startup) {
  for (const rtt of [8, 37, 60, 140]) for (const hz of [60, 120]) {
    console.log(JSON.stringify(await playback(rtt, hz, true)));
  }
  console.log(JSON.stringify(await playback(60, 60, false)));
}
