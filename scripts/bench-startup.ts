import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const UI_URI = "ui://sim-stage/viewer";
const { values } = parseArgs({ options: { runs: { type: "string", default: "12" }, json: { type: "boolean", default: false } } });
const RUNS = Number(values.runs);
assert.ok(Number.isInteger(RUNS) && RUNS >= 3 && RUNS <= 100, "--runs must be 3..100");

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "packages/sim-stage-mcp/dist");
const serverEntry = join(dist, "server.js");
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };

function checkArrayItems(schema: unknown) {
  if (!schema || typeof schema !== "object") return;
  const obj = schema as Record<string, unknown>;
  if (obj.type === "array") assert.equal(Array.isArray(obj.items), false, "Tuple array items break Codex schemas");
  for (const child of Object.values(obj)) (Array.isArray(child) ? child : [child]).forEach(checkArrayItems);
}

function stats(samples: number[], warmup: number, unit = "ms") {
  assert.ok(samples.length > 0 && samples.every(Number.isFinite));
  const s = [...samples].sort((a, b) => a - b);
  const pct = (p: number) => s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)]!;
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return { n: s.length, warmup, unit, p50: r(pct(0.5)), p95: r(pct(0.95)), mean: r(s.reduce((a, b) => a + b, 0) / s.length), max: r(s.at(-1)!) };
}

async function coldStdioTrial() {
  const client = new Client({ name: "bench-startup", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], cwd: dist, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", chunk => { stderr += chunk.toString(); });
  try {
    const t0 = performance.now();
    await client.connect(transport, { timeout: 15_000 });
    const tConnect = performance.now();
    const { tools } = await client.listTools();
    const tTools = performance.now();
    const { resources } = await client.listResources();
    const res = await client.readResource({ uri: UI_URI });
    const tRead = performance.now();

    const info = client.getServerVersion();
    assert.equal(info?.name, "sim-stage");
    assert.equal(info?.version, version);
    assert.equal(tools.length, 26);
    for (const tool of tools) checkArrayItems(tool.inputSchema);
    assert.equal((tools.find(t => t.name === "open_sim_stage")!._meta?.ui as Record<string, unknown> | undefined)?.resourceUri, UI_URI);
    assert.equal((tools.find(t => t.name === "device_connect")!.inputSchema.properties as Record<string, { type?: string }>).share?.type, "boolean");
    assert.equal((tools.find(t => t.name === "device_capture")!.inputSchema.properties as Record<string, { type?: string }>).updateAccessibilityPreference?.type, "boolean");
    assert.ok(resources.some(r => r.uri === UI_URI));
    const viewer = res.contents.find(c => c.uri === UI_URI);
    assert.ok(viewer && "text" in viewer && typeof viewer.text === "string" && viewer.mimeType === "text/html;profile=mcp-app");
    assert.match(viewer.text, /<main id="root"><\/main>/);
    assert.match(viewer.text, /<style>[\s\S]+<\/style>/);
    assert.match(viewer.text, /<script type="module">[\s\S]+<\/script>/);
    assert.doesNotMatch(viewer.text, /<(?:script|link)\b[^>]*(?:src|href)=/i);
    return { connect: tConnect - t0, listTools: tTools - tConnect, readWidget: tRead - tTools, total: tRead - t0, htmlBytes: Buffer.byteLength(viewer.text, "utf8") };
  } catch (error) {
    throw new Error(`Cold stdio failed (${stderr.trim() || "no stderr"})`, { cause: error });
  } finally { await client.close(); }
}

async function cleanEofTrial() {
  const child = spawn(process.execPath, [serverEntry], { cwd: dist, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  try {
    const line = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`init timeout: ${stderr}`)), 10_000);
      let buf = "";
      child.once("error", err => { clearTimeout(timer); reject(err); });
      child.stdout.on("data", chunk => { buf += chunk.toString("utf8"); const nl = buf.indexOf("\n"); if (nl >= 0) { clearTimeout(timer); resolve(buf.slice(0, nl)); } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "bench-eof", version: "1" } } })}\n`);
    });
    assert.equal((JSON.parse(line) as { result?: { serverInfo?: { name?: string } } }).result?.serverInfo?.name, "sim-stage");
    const tDrop = performance.now();
    child.stdin.end();
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`EOF hang: ${stderr}`)); }, 5000);
      child.once("close", c => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 0, `Expected clean exit code 0, got ${code}`);
    return performance.now() - tDrop;
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
}

const serverBytes = (await stat(serverEntry)).size;
const coldWarmup = 2, connect: number[] = [], listTools: number[] = [], readWidget: number[] = [], total: number[] = [];
let htmlBytes = 0;
for (let i = 0; i < coldWarmup + RUNS; i++) {
  const s = await coldStdioTrial();
  htmlBytes = s.htmlBytes;
  if (i >= coldWarmup) { connect.push(s.connect); listTools.push(s.listTools); readWidget.push(s.readWidget); total.push(s.total); }
}
const concurrentWall: number[] = [], eofTeardown: number[] = [];
for (let i = 0; i < 4; i++) { const t0 = performance.now(); await Promise.all(Array.from({ length: 4 }, coldStdioTrial)); if (i >= 1) concurrentWall.push(performance.now() - t0); }
for (let i = 0; i < 6; i++) { const ms = await cleanEofTrial(); if (i >= 1) eofTeardown.push(ms); }

const result = {
  runtime: `bun ${typeof Bun !== "undefined" ? Bun.version : process.version}`,
  artifacts: { server_js_bytes: serverBytes, widget_html_bytes: htmlBytes },
  metrics: { cold_connect: stats(connect, coldWarmup), cold_list_tools: stats(listTools, coldWarmup), cold_read_widget: stats(readWidget, coldWarmup), cold_usable_total: stats(total, coldWarmup), stress_4x_concurrent_usable: stats(concurrentWall, 1), stress_eof_teardown: stats(eofTeardown, 1) },
};
if (values.json) console.log(JSON.stringify(result, null, 2));
else {
  console.log(`Sim Stage Cold Startup (${result.runtime}) | server.js: ${serverBytes} B | widget HTML: ${htmlBytes} B`);
  for (const [name, s] of Object.entries(result.metrics)) console.log(`${name.padEnd(28)} n=${String(s.n).padStart(2)} (warmup ${s.warmup}) | p50=${s.p50.toFixed(2).padStart(7)} ${s.unit} | p95=${s.p95.toFixed(2).padStart(7)} ${s.unit} | mean=${s.mean.toFixed(2).padStart(7)} ${s.unit} | max=${s.max.toFixed(2).padStart(7)} ${s.unit}`);
}
