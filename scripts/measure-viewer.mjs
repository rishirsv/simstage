// Standalone measurement harness for the *same* browser against two built previews.
// Only use an isolated simulator created by Sim Stage, with Probe in front.
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { chromium } from "playwright-core";
import { probeDevice } from "./probe-device.mjs";

const { values: flags } = parseArgs({ options: {
  url: { type: "string" }, owner: { type: "string" }, device: { type: "string" }, out: { type: "string" },
  relay: { type: "boolean" }, taps: { type: "string", default: "60" },
  seconds: { type: "string", default: "20" }, faults: { type: "string", default: "3" },
  h264: { type: "boolean" }, edge: { type: "string", default: "1024" },
  phase: { type: "string", default: "both" },
} });
const taps = Number(flags.taps), seconds = Number(flags.seconds), faults = Number(flags.faults), edge = Number(flags.edge);
if (!flags.out || !/^http:\/\/127\.0\.0\.1:\d+$/.test(flags.url) || !flags.device ||
    !["active", "idle", "both"].includes(flags.phase) || (flags.phase==="idle" && faults) ||
    ![seconds, taps, faults, edge].every(n => Number.isSafeInteger(n) && n >= 0) || !seconds || edge<320 || edge>8192) {
  throw new Error("Run node scripts/measure-viewer.mjs --url http://127.0.0.1:PORT --device TEST_UDID --out FILE [--relay] [--h264] [--edge 1024] [--phase both|active|idle] [--taps 60 --seconds 20 --faults 3]");
}
async function call(name, args = {}) {
  const response = await fetch(flags.url + "/api/tool", {method:"POST", redirect:"error", signal:AbortSignal.timeout(35_000), headers:{"Content-Type":"application/json"}, body:JSON.stringify({name, arguments:args})});
  const result = await response.json();
  if (!response.ok || result.isError) throw new Error(name + ": " + result.content[0].text);
  return result;
}
const { device } = await probeDevice(flags.url, flags.device, {owner:flags.owner, connected:false});
const sessionId = (await call("device_connect", {deviceId: device.id}))._meta["sim-stage/data"].id;
async function probe() {
  const result = await call("simulator_get_state", {sessionId, screenshot:"never"});
  const data = result._meta["sim-stage/data"];
  if (data.bundleId !== "dev.simstage.Probe" || data.coordinateSpace.height <= data.coordinateSpace.width)
    throw new Error("Launch dev.simstage.Probe in portrait first");
  const hierarchy = result._meta["sim-stage/hierarchy"];
  const match = hierarchy.match(/identifier: 'probe.tile'.*?value: (\d+)/);
  const title = hierarchy.match(/identifier: 'probe.animate', label: '(Animate|Stop)'/);
  if (!match || !title) throw new Error("Probe controls missing");
  return { count:Number(match[1]), moving:title[1] === "Stop" };
}
const initial = await probe();
if (initial.moving) throw new Error("Stop the probe animation before starting");
const server = Number(execFileSync("/usr/sbin/lsof", ["-nP","-t","-iTCP:"+new URL(flags.url).port,"-sTCP:LISTEN"], {encoding:"utf8"}).trim());
if (!Number.isInteger(server) || !server) throw new Error("Cannot identify server process");
const temp = await mkdtemp(join(tmpdir(), "sim-stage-measure-"));
const sampler = join(temp, "resources");
// Include persistent preview descendants and this browser's renderers. Exclude the test runner.
const run = promisify(execFile);
async function sample(browser) {
  const {stdout} = await run(sampler, [String(server), String(browser)], { timeout: 4000 });
  const processes = JSON.parse(stdout);
  for (const rows of [processes.server, processes.browser]) {
    if (!rows.length || new Set(rows.map(r=>r.pid)).size !== rows.length ||
        rows.some(row => !Object.values(row).every(n => Number.isFinite(n) && n >= 0))) {
      throw new Error("Invalid resource sample " + JSON.stringify(rows));
    }
  }
  return {time:performance.now(), ...processes};
}

// Collect transport timestamps without relying on the build's own telemetry.
// Both builds use 60 Hz timestamps per access unit. Pin the requested video size
// so a layout change cannot win by asking the encoder to do less work.
function instrument({edge, h264}) {
  if (h264) {
    const supports = VideoDecoder.isConfigSupported.bind(VideoDecoder);
    VideoDecoder.isConfigSupported = config => /^(hvc1|hev1)/.test(config.codec)
      ? Promise.resolve({supported:false,config}) : supports(config);
  }
  const now = () => performance.timeOrigin + performance.now();
  const stats = window.probe = { packets:[], draws:[], clicks:[], lifts:[], starts:[], errors:[], fps:0 };
  const received = new Map();
  let socket, failRead = false;
  function receive(id, capture) {
    const packet = {id,capture,receive:now()};
    stats.packets.push(packet);
    received.set(id, packet);
    if (received.size > 256) received.delete(received.keys().next().value);
  }
  const fetch = window.fetch;
  window.fetch = async (url, init) => {
    if (url !== "/api/tool") return fetch(url,init);
    const message = JSON.parse(init.body);
    if (message.name === "device_stream") {
      message.arguments.maxDimension = edge;
      init.body = JSON.stringify(message);
    }
    const response = await fetch(url,init);
    const json = response.json.bind(response);
    response.json = async () => {
      const result = await json();
      if (message.name === "device_stream" && !result.isError) {
        const {fps, format, maxDimension} = result.structuredContent;
        stats.fps = fps;
        received.clear();
        stats.starts.push({time:now(),format,fps,maxDimension});
      }
      if (message.name === "device_stream_read") {
        if (failRead) { failRead = false; throw new Error("Injected relay disconnect"); }
        for (const frame of result._meta?.["sim-stage/video"]?.frames ?? []) receive(frame.id,frame.capturedAtUnixMs);
      }
      if (result.isError) stats.errors.push({time:now(),tool:message.name,message:result.content[0].text.slice(0,150)});
      return result;
    };
    return response;
  };
  const NativeSocket = window.WebSocket;
  window.WebSocket = class extends NativeSocket {
    constructor(...args) {
      super(...args);
      socket = this;
      this.addEventListener("message", ({data}) => {
        if (typeof data === "string") return;
        const header = new DataView(data);
        receive(Number(header.getBigUint64(0)),Number(header.getBigUint64(8)));
      });
    }
  };
  window.failTransport = () => {
    if (socket) socket.close(); else failRead = true;
    return now();
  };
  const draw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (frame, ...args) {
    const result = draw.call(this,frame,...args);
    if (frame instanceof VideoFrame && this.canvas.isConnected) {
      const id = frame.timestamp / Math.round(1e6/stats.fps);
      const packet = received.get(id);
      if (!packet) throw new Error("No transport packet for frame "+id);
      received.delete(id);
      const row = {id,capture:packet.capture,draw:now(),width:frame.displayWidth,height:frame.displayHeight};
      stats.draws.push(row);
      requestAnimationFrame(() => {row.next = now();});
    }
    return result;
  };
  window.addEventListener("pointerdown", event => stats.clicks.push(now()),true);
  window.addEventListener("pointerup", event => stats.lifts.push(now()),true);
  window.probeReset = () => {
    stats.packets.length = stats.draws.length = stats.clicks.length = 0;
    return now();
  };
}
function percentile(list,p) {
  if (!list.length || !list.every(Number.isFinite)) throw new Error("Missing or nonfinite sample: "+JSON.stringify(list.slice(0,8)));
  return list.toSorted((a,b)=>a-b)[Math.ceil(list.length*p)-1];
}
const distribution = list => ({n:list.length,p50:percentile(list,.5),p95:percentile(list,.95),max:list.reduce((hi,v)=>Math.max(hi,v),-Infinity)});
let browser;
try {
  execFileSync("xcrun", ["clang", "-O2", fileURLToPath(new URL("./measure-processes.c", import.meta.url)), "-o", sampler]);
  browser = await chromium.launch({ channel:"chromium" });
  const session = await browser.newBrowserCDPSession();
  const browserPid = (await session.send("SystemInfo.getProcessInfo")).processInfo.find(p=>p.type==="browser").id;
  const page = await browser.newPage({viewport:{width:500,height:900},deviceScaleFactor:1});
  const errors = [];
  page.on("pageerror", err=>errors.push(err.message));
  const cdp = await page.context().newCDPSession(page);
  await page.addInitScript(instrument,{edge,h264:flags.h264});
  await page.goto(flags.url+(flags.relay ? "/?transport=mcp" : ""));
  await page.waitForFunction(()=>window.probe.draws[0]?.next);
  const meta = await page.evaluate(()=>({openMs:window.probe.draws[0].draw-performance.timeOrigin, first:window.probe.draws[0], streams:window.probe.starts}));
  if (meta.streams.length !== 1 || meta.streams[0].fps !== 60 || meta.streams[0].maxDimension !== edge ||
      meta.streams[0].format !== (flags.h264 ? "h264" : "hevc")) throw new Error("Unexpected codec or stream settings "+JSON.stringify(meta));
  const canvas = page.locator("canvas:visible").first();
  const click = async (x,y) => {
    const rect = await canvas.boundingBox();
    await page.mouse.click(rect.x+x*rect.width,rect.y+y*rect.height);
  };
  console.log("Start", browser.version(), meta);
  const result = {browser:browser.version(), relay:Boolean(flags.relay), runtime:device.runtime,
    page:{width:500,height:900,dpr:1}, ...meta, taps:[], settled:[], releases:[], recovery:[], restarts:[], phases:{}, errors};
  if (taps) {
    const region = await canvas.boundingBox();
    const images = [];
    const record = ({sessionId, data, metadata}) => {
      void cdp.send("Page.screencastFrameAck",{sessionId});
      images.push({jpeg:data, time:metadata.timestamp*1000});
    };
    cdp.on("Page.screencastFrame", record);
    // A quiet desynchronized canvas can stop the screencast before the final
    // release. Keep the compositor sampling outside both device pixels during
    // the input phase only. The two builds use identical sampling conditions.
    await page.evaluate(() => {
      const dot = document.createElement("span");
      dot.id = "probe-sampling";
      dot.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;background:white;z-index:65535;pointer-events:none";
      document.body.append(dot);
      dot.animate([{opacity:1},{opacity:0}],{duration:66,easing:"steps(2)",iterations:Infinity});
    });
    const ready = new Promise(resolve=>cdp.once("Page.screencastFrame",resolve));
    await cdp.send("Page.startScreencast",{format:"jpeg",quality:60,maxWidth:250,maxHeight:450,everyNthFrame:1});
    await ready;
    // Real browser input. Keep successive changes separate even at the tail.
    for (let i = 0; i < taps; i++) { await click(.5,.26); await delay(215+(i*17)%32); }
    await cdp.send("Page.stopScreencast");
    cdp.off("Page.screencastFrame", record);
    await page.evaluate(()=>document.querySelector("#probe-sampling").remove());
    const {clicks,lifts} = await page.evaluate(()=>({clicks:window.probe.clicks,lifts:window.probe.lifts}));
    const after = await probe();
    if (clicks.length !== taps || lifts.length !== taps || after.count !== initial.count+taps) throw new Error(JSON.stringify({clicks:clicks.length,lifts:lifts.length,expected:taps,initial,after,errors}));
    // Sample iOS pixels at x=25%, away from the pointer highlight. Decode only
    // after the trial to keep JPEG processing outside the measurement loop.
    const colors = await page.evaluate(async ({images,region}) => {
      const ctx = new OffscreenCanvas(1,1).getContext("2d",{willReadFrequently:true});
      const output = [];
      for (const {jpeg,time} of images) {
        const bytes = Uint8Array.fromBase64(jpeg);
        const b = await createImageBitmap(new Blob([bytes],{type:"image/jpeg"}));
        const sample = x => {
          ctx.drawImage(b,(region.x+region.width*x)*b.width/innerWidth,(region.y+region.height*.26)*b.height/innerHeight,1,1,0,0,1,1);
          return ctx.getImageData(0,0,1,1).data;
        };
        const [r,g] = sample(.25);
        const [red,green,blue] = sample(.75);
        b.close();
        const released = Math.min(red,green,blue)>190 ? 1 : Math.max(red,green,blue)<65 ? 0 : null;
        output.push({time,green:g>r+50?1:r>g+50?0:null,released,rgb:[red,green,blue]});
      }
      return output;
    },{images,region});

    images.length = 0;
    const missing = [];
    result.timing = {initial,after,clicks,lifts,colors,missing};
    for (let i=0;i<taps;i++) {
      if (lifts[i] < clicks[i]) throw new Error("Reversed press and lift at tap "+i);
      const frame = colors.find(({time,green})=>time>=clicks[i] && (i===taps-1 || time<clicks[i+1]) && green===(initial.count+i+1)%2);
      const done = frame && colors.find(f=>f.time>=lifts[i] && (i===taps-1 || f.time<clicks[i+1]) && f.green===frame.green && f.released===frame.green);
      if (!done) missing.push({index:i,marker:frame ? "lift" : "press"});
      result.taps.push(frame ? frame.time-clicks[i] : null);
      result.settled.push(done ? done.time-clicks[i] : null);
      result.releases.push(done ? done.time-lifts[i] : null);
    }
    if (missing.length) {
      console.error("Incomplete visual responses. Saving all observations and failing this trial.",missing);
      process.exitCode = 1;
    } else {
      console.log("Composited input ms",distribution(result.taps));
      console.log("Completed tap ms",distribution(result.settled));
    }
  }
  async function observe(name) {
    const samples = [await sample(browserPid)];
    const start = await page.evaluate(()=>window.probeReset());
    const packets = [], rows = [];
    let stop;
    for (let i=1;i<=seconds;i++) {
      await delay(Math.max(0,samples[0].time+1000*i-performance.now()));
      samples.push(await sample(browserPid));
      // Drain long trials in small blocks so the instrumentation itself does
      // not look like a growing viewer heap.
      if (i%60===0 || i===seconds) {
        const block = await page.evaluate(()=>({
          packets:window.probe.packets.splice(0),draws:window.probe.draws.splice(0),
          stop:performance.timeOrigin+performance.now(), streams:window.probe.starts.length
        }));
        if (block.streams !== meta.streams.length) throw new Error("Unexpected stream restart at "+name+" "+i);
        packets.push(...block.packets);
        rows.push(...block.draws);
        stop = block.stop;
        if (seconds>60) console.log(name,i,"seconds,",block.draws.length,"draws this interval");
      }
    }
    const draws = rows.filter(d=>d.id>=packets[0]?.id);
    if (draws.some(d=>d.width!==meta.first.width || d.height!==meta.first.height || d.draw-d.capture < -1)) {
      throw new Error("Unexpected frame size or mismatched clock while measuring "+name);
    }
    const duration = (stop-start)/1000;
    if (!draws.length || !packets.length || errors.length) throw new Error(JSON.stringify({name,errors,packets:packets.length,draws:draws.length}));
    const ids = new Set(draws.map(r=>r.id));
    const gaps = [draws[0].draw - start, ...draws.slice(1).map((d,i)=>d.draw-draws[i].draw), stop - draws.at(-1).draw];
    // Count only fully observed packets between the first and last drawn frames.
    const complete = packets.filter(r=>r.id>=draws[0].id&&r.id<=draws.at(-1).id);
    const dropped = complete.filter(p=>!ids.has(p.id)).length;
    const missing = draws.at(-1).id-draws[0].id+1-complete.length;
    if (missing<0 || ids.size !== draws.length || draws.length+dropped !== complete.length ||
        complete.some((p,i)=>i && p.id<=complete[i-1].id) || draws.some((p,i)=>i && p.id<=draws[i-1].id))
      throw new Error("Stream changed during measurement "+JSON.stringify({name,missing,draws:draws.length,complete:complete.length}));
    const metrics = {duration, received:complete.length,drawn:draws.length,missing,dropped,drawHz:draws.length/duration,
      sampleGap:distribution(samples.slice(1).map((s,i)=>s.time-samples[i].time)),
      receiveAge:distribution(complete.map(f=>f.receive-f.capture)),
      drawAge:distribution(draws.map(f=>f.draw-f.capture)),
      nextAge:distribution(draws.filter(f=>f.next).map(f=>f.next-f.capture)),
      gap:distribution(gaps), ...(name === "active" ? {over100ms:gaps.filter(n=>n>100).length} : {})};
    for (const group of ["server","browser"]) {
      const rss = samples.map(sample=>sample[group].reduce((sum,row)=>sum+row.rss,0));
      const footprint = samples.map(s=>s[group].reduce((sum,row)=>sum+row.footprint,0));
      let cpu=0, energyNJ=0;
      for (let i=1;i<samples.length;i++) {
        for (const p of samples[i][group]) {
          const prior = samples[i-1][group].find(row=>row.pid===p.pid && row.start===p.start);
          if (prior) {
            if (p.cpu<prior.cpu || p.energyNJ<prior.energyNJ) throw new Error("Counter decreased for "+p.pid);
            cpu += p.cpu-prior.cpu;
            energyNJ += p.energyNJ-prior.energyNJ;
          }
        }
      }
      const span = (samples.at(-1).time-samples[0].time)/1000;
      metrics[group] = {cpuPct:100*cpu/span, energyJ:energyNJ/1e9, powerMW:energyNJ/1e6/span,
        footprintMiB:distribution(footprint), footprintDelta:footprint.at(-1)-footprint[0],
        rssMiB:distribution(rss),rssDelta:rss.at(-1)-rss[0]};
    }
    if (!Number.isFinite(metrics.browser.cpuPct) || !Number.isFinite(metrics.server.cpuPct)) throw new Error("Process sample invalid");
    console.log(name,metrics);
    result.phases[name] = {start,stop,metrics,samples,draws,packets};
    if (seconds>60) await writeFile(flags.out+"."+name,JSON.stringify(result.phases[name]),{flag:"wx"});
  }
  if (flags.phase !== "active") await observe("idle");
  const toggle = async moving => {
    await click(.855,.115);
    const start=performance.now();
    while ((await probe()).moving !== moving) {
      if (performance.now()-start > 4000) throw new Error("Animation state did not change");
    }
  };
  if (flags.phase !== "idle") {
    await toggle(true);
    try {
      await observe("active");
      for (let i=0;i<faults;i++) {
        const {fail,n} = await page.evaluate(()=>({n:window.probe.starts.length,fail:window.failTransport()}));
        await page.waitForFunction(n=>window.probe.starts.length>n && window.probe.draws.at(-1)?.capture>=window.probe.starts.at(-1).time,n,{timeout:20000});
        const restart = await page.evaluate(({fail,n})=>{
          const {starts,draws} = window.probe;
          const frame = draws.find(d=>d.capture>=fail && d.capture>=starts.at(-1).time);
          return {from:starts[n-1].format, streams:starts.slice(n), fail, frame, elapsedMs:frame.draw-fail};
        },{fail,n});
        result.restarts.push(restart);
        result.recovery.push(restart.elapsedMs);
        if (i+1<faults) await delay(5200); // separate failures by a healthy interval
      }
    } finally {
      if ((await probe()).moving) await toggle(false);
    }
  }
  for (const r of result.restarts) console.log("Recovery ms",r.from,"→",r.streams.map(s=>s.format).join(" → "),r.elapsedMs);
  result.toolErrors = await page.evaluate(()=>window.probe.errors);
  if (errors.length || result.toolErrors.length) throw new Error(JSON.stringify({errors,toolErrors:result.toolErrors}));
  await writeFile(flags.out,JSON.stringify(result),{flag:"wx"});
} finally {
  await browser?.close();
  await unlink(sampler).catch(error => { if (error.code !== "ENOENT") throw error; });
  await rmdir(temp);
}
