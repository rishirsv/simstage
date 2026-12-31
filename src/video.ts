import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { maxStreamDimension, minStreamDimension, VIDEO_MAX_FRAME_AGE_MS, type DeviceActivity, type DeviceFocus, type LiveInput } from "./shared.js";
import { declareH264DecodeOrder, inspectVideoAccessUnit, provisionalCodec, type VideoCodec } from "./video-codec.js";

/** The helper encodes each frame the simulator renders, which is 60 Hz on current runtimes. */
export const VIDEO_FPS = 60;

/** No touch has been sent. Delivery failures after dispatch must never be retried. */
export class GestureUnavailableError extends Error {}

export interface VideoStream {
  sessionId: string;
  url: string;
  codec: string;
  format: VideoCodec;
  fps: number;
  streamId?: string;
  maxDimension?: number;
}

export interface VideoBatch {
  sessionId: string;
  streamId: string;
  /** Batches are numbered in the order served, so a viewer can detect a lost or repeated batch. */
  sequence: number;
  /** Native capture Unix milliseconds are compared only on this server. */
  frames: Array<{ id: number; capturedAtUnixMs: number; ageMs: number; data: string }>;
  /** Monotonic time waiting for frames, excluding serialization and delivery. */
  waitMs?: number;
  active: true;
  /** Device actions since the previous batch, added by the hub. */
  activity?: DeviceActivity[];
  /** Another device this server connected since; the viewer follows it. */
  focus?: DeviceFocus;
}

export interface NativeVideoFrame { id: number; capturedAtUnixMs: number; data: Buffer }

/** Each length-prefixed record contains uint64be ID, uint64be Unix capture ms, then Annex B. */
export class AccessUnitReader {
  private header = Buffer.allocUnsafe(4);
  private partial?: Buffer;
  private filled = 0;

  push(chunk: Buffer, consume: (frame: NativeVideoFrame, packet: Buffer) => void) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.partial) {
        let size: number;
        if (!this.filled && chunk.length - offset >= 4) {
          size = chunk.readUInt32BE(offset);
          offset += 4;
        } else {
          const copied = chunk.copy(this.header, this.filled, offset);
          this.filled += copied;
          offset += copied;
          if (this.filled < 4) return;
          size = this.header.readUInt32BE(0);
          this.filled = 0;
        }
        if (size <= 16 || size > 8 * 1024 * 1024) throw new Error("Invalid simulator video access unit.");
        // A complete packet already has the WebSocket wire format. Allocate
        // at most once when the OS splits a large packet across pipe reads.
        if (chunk.length - offset >= size) {
          // Bun can hand a 512-byte delta to us in a 64 KiB pipe allocation.
          // Keep short reads from pinning that allocation while the relay waits.
          const packet = chunk.subarray(offset, offset + size);
          this.emit(chunk.byteLength * 4 < chunk.buffer.byteLength ? Buffer.from(packet) : packet, consume);
          offset += size;
          continue;
        }
        this.partial = Buffer.allocUnsafe(size);
      }
      const copied = chunk.copy(this.partial, this.filled, offset);
      this.filled += copied;
      offset += copied;
      if (this.filled < this.partial.length) return;
      const packet = this.partial;
      this.partial = undefined;
      this.filled = 0;
      this.emit(packet, consume);
    }
  }

  private emit(packet: Buffer, consume: (frame: NativeVideoFrame, packet: Buffer) => void) {
    consume({ id: Number(packet.readBigUInt64BE(0)), capturedAtUnixMs: Number(packet.readBigUInt64BE(8)), data: packet.subarray(16) }, packet);
  }
}

const INPUT_LAG_MS = 50;

/**
 * Replays viewer input with its original spacing so flick velocity survives
 * batching, while a late batch never adds more than INPUT_LAG_MS of delay.
 */
export class LiveInputPacer {
  private queue: Array<{ at: number; line: string }> = [];
  private last = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly write: (lines: string) => void, private readonly now = () => performance.now()) {}

  push(events: LiveInput[], requestId?: number, scripted = false) {
    const arrival = this.now();
    const first = events[0]!;
    // A late batch should trace the whole curve instead of squeezing every
    // sample past the lag limit onto the same instant. Explicit agent paths
    // are timed in advance, so their requested spacing remains unchanged.
    // Waiting for a lift acknowledgment can delay that lift. Do not carry
    // this delay into the next independent gesture or Home press.
    const continuing = first.type === "move" || first.type === "up";
    const lead = !scripted && continuing ? Math.max(0, this.last + first.dt - arrival) : 0;
    const duration = lead + events.reduce((sum, event) => sum + event.dt, 0) - first.dt;
    const scale = scripted || !duration ? 1 : Math.min(1, INPUT_LAG_MS / duration);
    const xy = (point: { x: number; y: number }) => `${point.x.toFixed(5)} ${point.y.toFixed(5)}`;
    this.last = arrival + lead * scale;
    for (const [index, event] of events.entries()) {
      if (index) this.last += event.dt * scale;
      const line = event.type === "home" ? "home" : `t ${event.type[0]} ${xy(event)}${event.second ? " " + xy(event.second) : ""}`;
      this.queue.push({ at: this.last, line: line + "\n" });
    }
    if (requestId !== undefined) this.queue.push({ at: this.last, line: `ack ${requestId}\n` });
    this.drain();
  }

  close() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.queue = [];
    this.last = -Infinity;
  }

  private drain() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = this.now();
    let lines = "";
    while (this.queue.length && this.queue[0]!.at <= now + 1) lines += this.queue.shift()!.line;
    if (lines) this.write(lines);
    if (this.queue.length) this.timer = setTimeout(() => this.drain(), this.queue[0]!.at - now);
  }
}

interface Channel {
  key: string;
  format: VideoCodec;
  sessionId: string;
  deviceId: string;
  maxDimension?: number;
  clients: Set<WebSocket>;
  waitingForKey: Set<WebSocket>;
  relays: Set<Relay>;
  process?: ChildProcessWithoutNullStreams;
  stderr: string;
  diagnostics: string;
  emittedFrames: number;
  input?: { available: boolean; message?: string };
  pacer?: LiveInputPacer;
  // Stream ids identify the viewer that may continue or cancel a contact.
  // Sequences fence off late downs when an emergency release overtakes them.
  sequences: Map<string, number>;
  gesture?: { owner: string; fingers: number; request?: number; error?: string };
  keyframeRequestedAt?: number;
  heartbeat: ReturnType<typeof setInterval>;
  startup?: ReturnType<typeof setTimeout>;
  settles: Map<number, { resolve: (quiet: boolean) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>;
}
interface Ticket { sessionId: string; deviceId: string; format: VideoCodec; maxDimension?: number; url: string; timer: ReturnType<typeof setTimeout> }
interface PendingRead { startedAt: number; resolve: (batch: VideoBatch) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
interface Relay {
  format: VideoCodec;
  sessionId: string;
  streamId: string;
  channel: Channel;
  frames: NativeVideoFrame[];
  bytes: number;
  waitingForKey: boolean;
  reads: PendingRead[];
  sequence: number;
  closed: boolean;
  error?: Error;
  idle?: ReturnType<typeof setTimeout>;
}

const RELAY_BYTES = 2 * 1024 * 1024;
const RELAY_FRAMES = 30;
const READ_WAIT_MS = 250;

function channelKey(sessionId: string, format: VideoCodec, maxDimension?: number) {
  return `${sessionId}:${format}${maxDimension ? `:${maxDimension}` : ""}`;
}

function nativeFailure(stderr: string): string {
  for (const line of stderr.trim().split("\n").reverse()) {
    try {
      const event = JSON.parse(line) as { event?: string; message?: string };
      if (event.event === "error" && typeof event.message === "string") return event.message;
    } catch { /* Non-JSON launch diagnostics remain useful to the viewer. */ }
  }
  return stderr.trim();
}

export interface SimulatorVideoOptions {
  helper?: URL;
  launch?: (deviceId: string, format: VideoCodec, options: { maxDimension?: number }) => ChildProcessWithoutNullStreams;
  keepAlive?: (sessionId: string) => void;
}

/** Viewers share an encoder per session, codec and size, with single-use capabilities. */
export class SimulatorVideo {
  private server?: Server;
  private sockets?: WebSocketServer;
  private listening?: Promise<string>;
  private readonly socketIds = new WeakMap<WebSocket, string>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly channels = new Map<string, Channel>();
  private readonly relays = new Map<string, Relay>();
  private closed = false;
  private settleId = 0;
  constructor(private readonly options: SimulatorVideoOptions = {}) {}

  origin(): Promise<string> {
    if (this.closed) return Promise.reject(new Error("Simulator video is closed."));
    if (this.listening) return this.listening;
    this.listening = this.listen().catch(error => {
      this.listening = undefined;
      this.sockets?.close();
      this.server?.close();
      throw error;
    });
    return this.listening;
  }

  private async listen(): Promise<string> {
    const server = createServer((_request, response) => response.writeHead(404).end());
    const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 });
    this.server = server;
    this.sockets = sockets;
    server.on("upgrade", (request, socket, head) => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const token = request.url?.match(/^\/video\/([a-f0-9]{48})$/)?.[1];
      const ticket = token ? this.tickets.get(token) : undefined;
      if (request.headers.host !== `127.0.0.1:${port}` || !ticket || this.closed) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      clearTimeout(ticket.timer);
      this.tickets.delete(token!);
      sockets.handleUpgrade(request, socket, head, client => this.watch(client, ticket, token!));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Simulator video did not bind to loopback.");
    return `ws://127.0.0.1:${address.port}`;
  }

  async stream(sessionId: string, deviceId: string, format: VideoCodec = "h264", maxDimension?: number): Promise<VideoStream> {
    const origin = await this.origin();
    if (this.closed) throw new Error("Simulator video is closed.");
    const token = randomBytes(24).toString("hex");
    const url = `${origin}/video/${token}`;
    const timer = setTimeout(() => this.tickets.delete(token), 30_000);
    timer.unref();
    this.tickets.set(token, { sessionId, deviceId, format, maxDimension, url, timer });
    return { sessionId, streamId: token, url, format, codec: provisionalCodec(format), fps: VIDEO_FPS, ...(maxDimension ? { maxDimension } : {}) };
  }

  /**
   * MCP app hosts read native access units without allowing loopback CSP. A
   * read returns as soon as frames are buffered, otherwise after READ_WAIT_MS.
   */
  async read(sessionId: string, streamId: string, recover = false): Promise<VideoBatch> {
    if (this.closed) throw new Error("Simulator video is closed.");
    let relay = this.relays.get(streamId);
    if (!relay) {
      const ticket = this.tickets.get(streamId);
      if (!ticket || ticket.sessionId !== sessionId) throw new Error("Simulator video stream expired or is unavailable.");
      clearTimeout(ticket.timer);
      this.tickets.delete(streamId);
      relay = this.createRelay(ticket, streamId);
    }
    if (relay.sessionId !== sessionId) throw new Error("Simulator video stream belongs to another session.");
    if (relay.closed) throw relay.error ?? new Error("Simulator video stream stopped.");
    if (relay.reads.length) throw new Error("A simulator video read is already in progress for this stream.");
    const current = relay;
    if (recover || (current.frames.length && Date.now() - current.frames[0]!.capturedAtUnixMs > VIDEO_MAX_FRAME_AGE_MS)) this.skipToKeyframe(current);
    this.armRelayIdle(current);
    if (current.waitingForKey) this.requestKeyframe(current.channel);
    return new Promise<VideoBatch>((resolve, reject) => {
      const read: PendingRead = {
        startedAt: performance.now(), resolve, reject,
        timer: setTimeout(() => {
          const index = current.reads.indexOf(read);
          if (index < 0) return;
          current.reads.splice(index, 1);
          resolve({ ...this.batch(current, []), waitMs: performance.now() - read.startedAt });
        }, READ_WAIT_MS),
      };
      current.reads.push(read);
      this.serve(current);
    });
  }

  stop(sessionId: string, streamId: string) {
    const ticket = this.tickets.get(streamId);
    if (ticket?.sessionId === sessionId) {
      clearTimeout(ticket.timer);
      this.tickets.delete(streamId);
    }
    const relay = this.relays.get(streamId);
    if (relay?.sessionId === sessionId) this.stopRelay(relay);
  }

  hasLiveGesture(sessionId: string): boolean {
    for (const channel of this.channels.values()) {
      const owner = channel.gesture?.owner;
      if (channel.sessionId === sessionId && owner && owner !== "path" && owner !== "tap" && owner !== "key") return true;
    }
    return false;
  }

  private inputChannel(sessionId: string, streamId?: string) {
    return [...this.channels.values()].find(channel => channel.sessionId === sessionId &&
      channel.process?.exitCode === null && channel.process.signalCode === null &&
      (streamId === undefined ? channel.input?.available === true : channel.sequences.has(streamId)));
  }

  /** Queue a new encoded size without replacing the viewer or its live contacts. */
  resize(sessionId: string, streamId: string, maxDimension: number): boolean {
    if (!Number.isInteger(maxDimension) || maxDimension < minStreamDimension || maxDimension > maxStreamDimension) {
      throw new RangeError(`Video size must be an integer from ${minStreamDimension} to ${maxStreamDimension} pixels.`);
    }
    const channel = streamId ? this.inputChannel(sessionId, streamId) : undefined;
    if (!channel?.process?.stdin.writable) throw new Error("Simulator video stream expired or is unavailable.");
    if (channel.clients.size + channel.relays.size > 1) return false;

    channel.process.stdin.write(`resize ${maxDimension}\n`);
    // Keep a preexisting encoder at the requested size available to new viewers.
    const key = channelKey(sessionId, channel.format, maxDimension);
    this.channels.delete(channel.key);
    channel.key = this.channels.has(key) ? `${key}:${streamId}` : key;
    channel.maxDimension = maxDimension;
    this.channels.set(channel.key, channel);
    return true;
  }

  /** A batch completes only after the native HID callbacks, never on a pipe write. */
  input(sessionId: string, events: LiveInput[], streamId?: string, sequence?: number): Promise<void> {
    if (this.closed) throw new Error("Simulator video is closed.");
    const channel = this.inputChannel(sessionId, streamId);
    if (!channel || channel.input?.available === false) {
      const unavailable = channel ?? [...this.channels.values()].find(candidate => candidate.sessionId === sessionId && candidate.input?.available === false);
      throw new Error(unavailable ? `Live input is unavailable: ${unavailable.input?.message ?? "SimulatorKit rejected the connection."}` : "Live input needs running simulator video for this session.");
    }
    if (sequence !== undefined) {
      if (!streamId || sequence <= channel.sequences.get(streamId)!) throw new Error("Ignoring outdated simulator input.");
      channel.sequences.set(streamId, sequence);
    }
    const owner = streamId ?? "legacy";
    if (events.length === 1 && events[0]!.type === "cancel") {
      return channel.gesture?.owner === owner ? this.cancel(channel) : Promise.resolve();
    }
    // A human down stops an agent gesture, including a pending long press
    // or the gap before the second contact of a double tap.
    const active = [...this.channels.values()].find(other => other.sessionId === sessionId && other.gesture);
    if ((active?.gesture?.owner === "path" || active?.gesture?.owner === "tap") && events[0]?.type === "down") {
      return this.cancel(active, owner).then(() => {
        if (streamId && channel.sequences.get(streamId) !== (sequence ?? 0)) throw new Error("Ignoring outdated simulator input.");
        return this.paced(channel, events, owner);
      });
    }
    return this.paced(channel, events, owner);
  }

  private paced(channel: Channel, events: LiveInput[], owner: string) {
    let fingers = channel.gesture?.fingers ?? 0;
    for (const event of events) {
      if (event.type === "cancel") { fingers = 0; continue; }
      if (event.type === "home") {
        if (fingers) throw new Error("Release the touch before pressing Home.");
        continue;
      }
      const count = event.second ? 2 : 1;
      if (event.type === "down" ? fingers !== 0 : !fingers || (event.type === "up" && fingers !== count)) throw new Error("Touch no longer matches the active gesture. Start a new gesture.");
      fingers = event.type === "up" ? 0 : count;
    }
    const scripted = owner === "path";
    if (!events.length || (scripted && fingers)) throw new Error("A simulator path needs a complete gesture.");
    const duration = scripted ? events.reduce((sum, e) => sum + e.dt, 0) : INPUT_LAG_MS;
    return this.command(channel, owner, fingers, "gesture", duration, id => {
      channel.pacer ??= new LiveInputPacer(lines => {
        if (!channel.process?.stdin.writable) this.fail(channel, "The simulator input connection closed.");
        else channel.process.stdin.write(lines);
      });
      channel.pacer.push(events, id, scripted);
    });
  }

  private cancel(channel: Channel, nextOwner?: string) {
    const { owner, request } = channel.gesture!;
    channel.pacer?.close();
    const interrupted = request !== undefined ? channel.settles.get(request) : undefined;
    if (interrupted) {
      clearTimeout(interrupted.timer);
      channel.settles.delete(request!);
      channel.gesture = undefined;
    }
    // Keep a headless path's temporary helper alive until the lift is confirmed.
    return this.command(channel, nextOwner ?? owner, 0, "release", 0, id => channel.process!.stdin.write(`reset ${id}\n`))
      .finally(() => interrupted?.reject(new Error("Simulator gesture was interrupted.")));
  }

  private command(channel: Channel, owner: string, fingers: number, action: string, duration: number, send: (id: number) => void): Promise<void> {
    if (!channel.process?.stdin.writable) {
      this.fail(channel, "The simulator input connection closed.");
      return Promise.reject(new Error("The simulator input connection closed."));
    }
    for (const candidate of this.channels.values()) {
      if (candidate.sessionId === channel.sessionId && candidate.gesture &&
          (candidate !== channel || candidate.gesture.owner !== owner || candidate.gesture.request !== undefined)) {
        return Promise.reject(new Error("Another gesture is active on this simulator."));
      }
    }
    this.options.keepAlive?.(channel.sessionId);
    const id = ++this.settleId;
    channel.gesture = { owner, fingers, request: id };
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const message = channel.gesture?.error ?? `Simulator ${action} acknowledgment timed out. Observe before retrying.`;
        channel.settles.get(id)?.reject(new Error(message));
        // If the helper is wedged we cannot know whether a finger is held.
        // Stop this channel so native teardown lifts it before reconnection.
        this.fail(channel, message);
      }, duration + 3000);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        channel.settles.delete(id);
        if (channel.gesture?.request === id) channel.gesture = !error && fingers ? { owner, fingers } : undefined;
        if (error) reject(error);
        else resolve();
      };
      channel.settles.set(id, {
        timer, reject: finish,
        // A reset supersedes the preceding gesture. Its error diagnostic may
        // still be in the pipe, but a successful reset confirms the lift.
        resolve: success => finish(success && (action === "release" || !channel.gesture?.error) ? undefined : new Error(channel.gesture?.error ?? `Simulator ${action} delivery failed. Observe before retrying.`)),
      });
      try { send(id); }
      catch (error) { this.fail(channel, String(error)); }
    });
  }

  /** Acknowledged input-only tap, when an active helper supports simulator input. */
  tap(sessionId: string, x: number, y: number, count = 1, duration = 0.05): Promise<void> | undefined {
    const channel = this.inputChannel(sessionId);
    if (channel) return this.command(channel, "tap", 0, "tap", duration * count * 1000,
      id => channel.process!.stdin.write(`tap ${id} ${x} ${y} ${count} ${duration}\n`));
  }

  key(sessionId: string, usage: number, modifiers: number): Promise<void> | undefined {
    const channel = this.inputChannel(sessionId);
    if (channel) return this.command(channel, "key", 0, "key", 0,
      id => channel.process!.stdin.write(`key ${id} ${usage} ${modifiers}\n`));
  }

  /** A headless path uses the same observed, correctly oriented input bridge. */
  async path(sessionId: string, deviceId: string, events: LiveInput[], check?: () => void) {
    let channel = this.inputChannel(sessionId);
    if (channel && !channel.startup) {
      check?.();
      return this.paced(channel, events, "path");
    }
    const offline = !channel && [...this.channels.values()].find(c => c.sessionId === sessionId && c.input?.available === false);
    if (offline) throw new GestureUnavailableError(offline.input?.message ?? "Simulator gesture input is unavailable.");
    const stream = await this.stream(sessionId, deviceId, "h264", minStreamDimension);
    const streamId = stream.streamId!;
    try {
      check?.();
      // Dimensions and rotation are initialized on the first encoded frame.
      while (!(await this.read(sessionId, streamId)).frames.length) { /* bounded by capture startup */ }
      channel = this.inputChannel(sessionId, streamId);
      if (!channel || channel.input?.available === false) throw new GestureUnavailableError(channel?.input?.message ?? "Simulator gesture input is unavailable.");
      check?.();
      await this.paced(channel, events, "path");
    } finally {
      this.stop(sessionId, streamId);
    }
  }

  hasCapture(sessionId: string): boolean {
    return [...this.channels.values()].some(channel => channel.sessionId === sessionId && !!channel.process?.stdin.writable);
  }

  /** Guard an observation against activity on any of its shared capture streams. */
  watchFrames(sessionId: string): (() => boolean) | undefined {
    const watching = [...this.channels.values()]
      .filter(channel => channel.sessionId === sessionId && channel.process?.stdin.writable)
      .map(channel => ({ channel, before: channel.emittedFrames }));
    if (!watching.length) return undefined;
    return () => watching.some(({ channel, before }) =>
      this.channels.get(channel.key) !== channel || channel.emittedFrames - before > 1);
  }

  /** Uses the active damage callback, never idle-refresh output, to settle an action. */
  waitForIdle(sessionId: string, budgetMs = 2000): Promise<boolean> | undefined {
    const channel = [...this.channels.values()].find(channel => channel.sessionId === sessionId && channel.process?.stdin.writable);
    if (!channel) return undefined;
    const id = ++this.settleId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { channel.settles.delete(id); reject(new Error("Simulator settling bridge timed out.")); }, budgetMs + 1000);
      channel.settles.set(id, { resolve, reject, timer });
      channel.process!.stdin.write(`s ${id} 150 ${budgetMs}\n`);
    });
  }

  private batch(relay: Relay, frames: VideoBatch["frames"]): VideoBatch {
    return { sessionId: relay.sessionId, streamId: relay.streamId, sequence: relay.sequence++, frames, active: true };
  }

  private serve(relay: Relay) {
    if (!relay.frames.length || !relay.reads.length) return;
    const read = relay.reads.shift()!;
    clearTimeout(read.timer);
    const waitMs = performance.now() - read.startedAt;
    const frames = relay.frames.map(frame => ({ id: frame.id, capturedAtUnixMs: frame.capturedAtUnixMs, ageMs: Math.max(0, Date.now() - frame.capturedAtUnixMs), data: frame.data.toString("base64") }));
    relay.frames = [];
    relay.bytes = 0;
    read.resolve({ ...this.batch(relay, frames), waitMs });
  }

  private deliver(relay: Relay, unit: NativeVideoFrame, key: boolean) {
    if (relay.closed) return;
    if (unit.data.length > RELAY_BYTES) {
      if (key) this.stopRelay(relay, new Error("Simulator video keyframe exceeds the relay buffer limit."));
      else this.skipToKeyframe(relay);
      return;
    }
    // Byte/count limits bound memory; capture age determines presentation freshness.
    if (relay.bytes + unit.data.length > RELAY_BYTES || relay.frames.length >= RELAY_FRAMES) this.skipToKeyframe(relay);
    if (relay.waitingForKey) {
      if (!key) return;
      relay.waitingForKey = false;
    }
    relay.frames.push(unit);
    relay.bytes += unit.data.length;
    this.serve(relay);
  }

  private skipToKeyframe(relay: Relay) {
    relay.frames = [];
    relay.bytes = 0;
    relay.waitingForKey = true;
    // An idle reader requests its keyframe when it next reads.
    if (relay.reads.length) this.requestKeyframe(relay.channel);
  }

  /** At most one request is outstanding; the helper otherwise sends keyframes only while the screen changes. */
  private requestKeyframe(channel: Channel) {
    const now = performance.now();
    if (!channel.process?.stdin.writable || (channel.keyframeRequestedAt !== undefined && now - channel.keyframeRequestedAt < 1000)) return;
    channel.keyframeRequestedAt = now;
    channel.process.stdin.write("k\n");
  }

  private createRelay(ticket: Ticket, streamId: string): Relay {
    const channel = this.channelFor(ticket);
    const relay: Relay = {
      sessionId: ticket.sessionId, format: ticket.format, streamId, channel,
      frames: [], bytes: 0, waitingForKey: true, reads: [], sequence: 0, closed: false,
    };
    this.relays.set(streamId, relay);
    channel.relays.add(relay);
    channel.sequences.set(streamId, 0);
    this.armRelayIdle(relay);
    this.startCapture(channel);
    return relay;
  }

  private armRelayIdle(relay: Relay) {
    clearTimeout(relay.idle);
    relay.idle = setTimeout(() => this.stopRelay(relay, new Error("Simulator video stream expired after idle timeout.")), 10_000);
    relay.idle.unref();
  }

  private stopRelay(relay: Relay, error?: Error) {
    if (relay.closed) return;
    relay.closed = true;
    relay.error = error;
    clearTimeout(relay.idle);
    relay.frames = [];
    relay.bytes = 0;
    this.relays.delete(relay.streamId);
    for (const read of relay.reads.splice(0)) {
      clearTimeout(read.timer);
      read.reject(error ?? new Error("Simulator video stream stopped."));
    }
    const channel = relay.channel;
    channel.relays.delete(relay);
    this.releaseInput(channel, relay.streamId);
    if (!channel.clients.size && !channel.relays.size) this.stopChannel(channel);
  }

  private channelFor(ticket: Ticket): Channel {
    const key = channelKey(ticket.sessionId, ticket.format, ticket.maxDimension);
    let channel = this.channels.get(key);
    if (!channel) {
      channel = {
        key, format: ticket.format, sessionId: ticket.sessionId, deviceId: ticket.deviceId, maxDimension: ticket.maxDimension,
        clients: new Set(), sequences: new Map(), waitingForKey: new Set(), relays: new Set(), settles: new Map(), stderr: "", diagnostics: "", emittedFrames: 0,
        heartbeat: setInterval(() => {
          if (channel) {
            this.options.keepAlive?.(channel.sessionId);
            for (const socket of channel.clients) if (socket.readyState === WebSocket.OPEN) socket.ping();
          }
        }, 10_000),
      };
      channel.heartbeat.unref();
      this.channels.set(key, channel);
    }
    return channel;
  }

  private startCapture(channel: Channel) {
    this.options.keepAlive?.(channel.sessionId);
    if (channel.process) { this.requestKeyframe(channel); return; }
    try { this.capture(channel); }
    catch (error) { this.fail(channel, `Could not start simulator video: ${error instanceof Error ? error.message : String(error)}`); }
  }

  private watch(client: WebSocket, ticket: Ticket, streamId: string) {
    const current = this.channelFor(ticket);
    current.clients.add(client);
    this.socketIds.set(client, streamId);
    current.sequences.set(streamId, 0);
    current.waitingForKey.add(client);
    // Only dependency recovery is accepted here; input continues through typed MCP tools.
    client.on("message", (data, binary) => {
      if (!binary && data.toString() === "keyframe") { current.waitingForKey.add(client); this.requestKeyframe(current); }
      else client.close(1008, "Video connection accepts only keyframe recovery.");
    });
    client.on("error", () => client.terminate());
    client.once("close", () => {
      this.releaseClient(current, client);
    });
    let alive = true;
    client.on("pong", () => { alive = true; });
    const heartbeat = setInterval(() => {
      if (!alive) client.terminate();
      alive = false;
    }, 20_000);
    heartbeat.unref();
    client.once("close", () => clearInterval(heartbeat));
    this.startCapture(current);
  }

  private capture(channel: Channel) {
    const helper = this.options.helper ?? new URL("./simulator-stream", import.meta.url);
    const sizing = channel.maxDimension ? ["--max-dimension", String(channel.maxDimension)] : [];
    const process = this.options.launch
      ? this.options.launch(channel.deviceId, channel.format, { maxDimension: channel.maxDimension })
      : spawn(fileURLToPath(helper), [channel.deviceId, "--codec", channel.format, ...sizing], { stdio: ["pipe", "pipe", "pipe"] });
    channel.process = process;
    // The helper's first frame is a keyframe.
    channel.keyframeRequestedAt = performance.now();
    process.stdin.on("error", error => this.fail(channel, `Simulator input connection failed: ${error.message}`));
    const reader = new AccessUnitReader();
    channel.startup = setTimeout(() => this.fail(channel, "Simulator produced no playable video frames. Check the selected Xcode and booted simulator."), 15_000);
    channel.startup.unref();
    process.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      channel.stderr = (channel.stderr + text).slice(-3000);
      const lines = (channel.diagnostics + text).split("\n");
      channel.diagnostics = lines.pop()!.slice(-3000);
      for (const line of lines) this.diagnostic(channel, line);
    });
    process.stdout.on("data", (chunk: Buffer) => {
      if (this.channels.get(channel.key) !== channel) return;
      try {
        reader.push(chunk, (native, packet) => {
          channel.emittedFrames++;
          const encoded = native.data;
          const frame = inspectVideoAccessUnit(encoded, channel.format);
          const key = frame.keyFrame && frame.hasParameterSets;
          const declared = key && channel.format === "h264" ? declareH264DecodeOrder(encoded) : encoded;
          if (declared !== encoded) {
            native.data = Buffer.from(declared.buffer, declared.byteOffset, declared.byteLength);
            if (channel.clients.size) packet = Buffer.concat([packet.subarray(0, 16), native.data]);
          }
          if (key) {
            clearTimeout(channel.startup);
            channel.startup = undefined;
            channel.keyframeRequestedAt = undefined;
          }
          for (const client of channel.clients) {
            if (client.readyState !== WebSocket.OPEN) continue;
            // Closing preserves dependency order; the viewer reconnects at a new keyframe.
            if (client.bufferedAmount > 512 * 1024) {
              client.close(1013, "Simulator video viewer is too slow.");
              this.releaseClient(channel, client);
              continue;
            }
            if (channel.waitingForKey.has(client)) {
              if (!key) continue;
              channel.waitingForKey.delete(client);
            }
            client.send(packet, { binary: true });
          }
          for (const relay of channel.relays) this.deliver(relay, native, key);
        });
      } catch (error) { this.fail(channel, String(error)); }
    });
    process.once("error", error => this.fail(channel, `Could not start simulator video: ${error.message}`));
    // `close` runs after stdout/stderr drain, preserving the helper's final diagnostic.
    process.once("close", (code, signal) => {
      if (this.channels.get(channel.key) === channel) this.fail(channel, nativeFailure(channel.stderr) || `Simulator video stopped (${signal ?? code}).`);
    });
  }

  private diagnostic(channel: Channel, line: string) {
    try {
      const event = JSON.parse(line) as { event?: string; available?: unknown; message?: unknown; requestId?: number; quiet?: boolean; success?: boolean };
      if ((event.event === "settled" || event.event === "input-complete") && typeof event.requestId === "number") {
        const pending = channel.settles.get(event.requestId);
        if (pending) { clearTimeout(pending.timer); channel.settles.delete(event.requestId); pending.resolve(event.event === "input-complete" ? event.success === true : event.quiet === true); }
      }
      if (event.event === "input-error" && channel.gesture) {
        channel.gesture.error = typeof event.message === "string" ? event.message : "Simulator input failed.";
      }
      if (event.event === "input" && typeof event.available === "boolean") {
        channel.input = { available: event.available, ...(typeof event.message === "string" ? { message: event.message } : {}) };
      }
    } catch { /* Non-JSON output is kept only for failure messages. */ }
  }

  private fail(channel: Channel, message: string) {
    if (this.channels.get(channel.key) !== channel) return;
    for (const client of channel.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "error", message }));
    }
    this.stopChannel(channel, new Error(message));
  }

  private releaseInput(channel: Channel, streamId: string) {
    if (!channel.sequences.delete(streamId)) return;
    if (this.channels.get(channel.key) === channel && channel.gesture?.owner === streamId && (channel.clients.size || channel.relays.size)) {
      void this.cancel(channel).catch(error => this.fail(channel, error.message));
    }
  }

  private releaseClient(channel: Channel, client: WebSocket) {
    channel.clients.delete(client);
    this.releaseInput(channel, this.socketIds.get(client)!);
    channel.waitingForKey.delete(client);
    if (!channel.clients.size && !channel.relays.size) this.stopChannel(channel);
  }

  private stopChannel(channel: Channel, failure?: Error) {
    if (this.channels.get(channel.key) !== channel) return;
    this.channels.delete(channel.key);
    clearInterval(channel.heartbeat);
    clearTimeout(channel.startup);
    channel.pacer?.close();
    for (const [id, pending] of channel.settles) {
      clearTimeout(pending.timer);
      pending.reject(failure ?? new Error(channel.gesture?.request === id ? "Simulator input stopped." : "Simulator video stopped while settling."));
    }
    channel.settles.clear();
    channel.gesture = undefined;
    for (const client of channel.clients) client.close(1000, "Simulator video stopped.");
    for (const relay of channel.relays) this.stopRelay(relay, failure);
    const process = channel.process;
    if (process && process.exitCode === null) {
      process.stdin.end();
      process.kill("SIGTERM");
      const kill = setTimeout(() => { if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL"); }, 2000);
      kill.unref();
      process.once("exit", () => clearTimeout(kill));
    }
  }

  closeSession(sessionId: string) {
    for (const relay of this.relays.values()) if (relay.sessionId === sessionId) this.stopRelay(relay);
    for (const [token, ticket] of this.tickets) {
      if (ticket.sessionId === sessionId) { clearTimeout(ticket.timer); this.tickets.delete(token); }
    }
    for (const channel of this.channels.values()) if (channel.sessionId === sessionId) this.stopChannel(channel);
  }

  async close() {
    this.closed = true;
    for (const ticket of this.tickets.values()) clearTimeout(ticket.timer);
    this.tickets.clear();
    for (const relay of this.relays.values()) this.stopRelay(relay);
    for (const channel of this.channels.values()) this.stopChannel(channel);
    for (const client of this.sockets?.clients ?? []) client.terminate();
    this.sockets?.close();
    if (this.listening) await this.listening.catch(() => {});
    if (this.server?.listening) await new Promise<void>(resolve => this.server!.close(() => resolve()));
  }
}
