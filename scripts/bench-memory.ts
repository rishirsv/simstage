// Run with bun scripts/bench-memory.ts. Use the identical script on both revisions.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { AccessUnitReader, type NativeVideoFrame } from "../src/video.js";

function record(bytes: number, id: number) {
  const data = Buffer.alloc(20 + bytes, 0x41);
  data.writeUInt32BE(16 + bytes);
  data.writeBigUInt64BE(BigInt(id), 4);
  data.writeBigUInt64BE(BigInt(Date.now()), 12);
  return data;
}

function stats(samples: number[]) {
  assert.ok(samples.length && samples.every(Number.isFinite));
  samples.sort((a, b) => a - b);
  const p = (q: number) => Number(samples[Math.ceil(samples.length * q) - 1]!.toFixed(4));
  return { n: samples.length, p50: p(.5), p95: p(.95) };
}

// Hold frames until the reader catches up. Count each live allocation once,
// independently of GC timing or memory already held by the runtime.
async function pipe(bytes: number, count: number) {
  const reader = new AccessUnitReader();
  const frames: NativeVideoFrame[] = [];
  const child = spawn(process.execPath, ["-e", `
    const record = ${record.toString()};
    let id = 0;
    const timer = setInterval(() => {
      process.stdout.write(record(${bytes}, ++id));
      if (id === ${count}) clearInterval(timer);
    }, 16);
  `], { stdio: ["ignore", "pipe", "inherit"], timeout: 5000 });
  const backing = new Set<ArrayBufferLike>();
  child.stdout.on("data", (chunk: Buffer) => reader.push(chunk, frame => frames.push(frame)));
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.equal(frames.length, count);
  const expected = Buffer.alloc(bytes, 0x41);
  frames.forEach((frame, i) => {
    assert.equal(frame.id, i + 1);
    assert.ok(frame.data.equals(expected));
    backing.add(frame.data.buffer);
  });
  return [...backing].reduce((total, buf) => total + buf.byteLength, 0);
}

for (const [bytes, count] of [[512, 8], [512, 30], [2048, 8], [24576, 8]]) {
  const held: number[] = [];
  for (let run = 0; run < 6; run++) held.push(await pipe(bytes, count));
  console.log(JSON.stringify({ bytes, count, payload: bytes * count, liveBackingBytes: stats(held) }));
}

// Timed parser controls. Chunk construction and correctness checks are excluded.
for (const [bytes, split] of [[512, false], [24576, false], [512, true]] as const) {
  const chunks = Array.from({ length: 300 }, (_, i) => {
    const frame = record(bytes, i + 1);
    const slab = Buffer.allocUnsafe(65536);
    frame.copy(slab);
    return split ? [slab.subarray(0, 2), slab.subarray(2, 24), slab.subarray(24, frame.length)] : [slab.subarray(0, frame.length)];
  }).flat();
  const elapsed: number[] = [];
  for (let run = 0; run < 55; run++) {
    const reader = new AccessUnitReader();
    let n = 0, total = 0;
    function consume(frame: NativeVideoFrame) { n++; total += frame.data.byteLength; }
    const start = performance.now();
    for (const chunk of chunks) reader.push(chunk, consume);
    const duration = performance.now() - start;
    assert.equal(n, 300);
    assert.equal(total, n * bytes);
    if (run >= 5) elapsed.push(duration);
  }
  console.log(JSON.stringify({ bytes, split, msPer300: stats(elapsed) }));
}
