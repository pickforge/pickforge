import crypto from "node:crypto";
import net from "node:net";
import { ObservationTimeoutError } from "@pickforge/lab-core";
import { parseDisplayNumber } from "./display.js";

const MAX_RGB_BYTES = 64 * 1024 * 1024;
const X11_GET_IMAGE = 73;
const Z_PIXMAP = 2;
const ROW_CHUNK_PIXELS = 16_384;

interface X11ScreenFormat {
  root: number;
  width: number;
  height: number;
  msbFirst: boolean;
  rShift: number;
  gShift: number;
  bShift: number;
}

interface ChannelShifts {
  rShift: number;
  gShift: number;
  bShift: number;
}

function maskShift(mask: number): number | undefined {
  if (mask === 0x0000_00ff) return 0;
  if (mask === 0x0000_ff00) return 8;
  if (mask === 0x00ff_0000) return 16;
  if (mask === 0xff00_0000) return 24;
  return undefined;
}

function parseVisualMasks(reply: Buffer, offset: number): ChannelShifts | undefined {
  const visualClass = reply[offset + 4]!;
  const bitsPerRgb = reply[offset + 5]!;
  // Only TrueColor (4) maps channel masks directly to RGB intensities.
  // DirectColor (5) routes channels through a mutable colormap.
  if (visualClass !== 4 || bitsPerRgb !== 8) {
    return undefined;
  }
  const rShift = maskShift(reply.readUInt32LE(offset + 8));
  const gShift = maskShift(reply.readUInt32LE(offset + 12));
  const bShift = maskShift(reply.readUInt32LE(offset + 16));
  if (rShift === undefined || gShift === undefined || bShift === undefined) {
    return undefined;
  }
  return { rShift, gShift, bShift };
}

function findVisualInDepth(
  reply: Buffer,
  offset: number,
  visualCount: number,
  rootVisual: number,
): ChannelShifts | undefined {
  for (let v = 0; v < visualCount; v += 1) {
    const pos = offset + v * 24;
    if (reply.readUInt32LE(pos) === rootVisual) {
      return parseVisualMasks(reply, pos);
    }
  }
  return undefined;
}

function findRootVisualMasks(
  reply: Buffer,
  screenOffset: number,
  rootVisual: number,
): ChannelShifts | undefined {
  const depthCount = reply[screenOffset + 39]!;
  let offset = screenOffset + 40;
  for (let d = 0; d < depthCount; d += 1) {
    if (offset + 8 > reply.length) return undefined;
    const visualCount = reply.readUInt16LE(offset + 2);
    offset += 8;
    if (offset + visualCount * 24 > reply.length) return undefined;
    const found = findVisualInDepth(reply, offset, visualCount, rootVisual);
    if (found !== undefined) return found;
    offset += visualCount * 24;
  }
  return undefined;
}

function has32BitFormat(reply: Buffer, formatsOffset: number, count: number, depth: number): boolean {
  for (let i = 0; i < count; i += 1) {
    const off = formatsOffset + i * 8;
    if (reply[off] === depth && reply[off + 1] === 32) return true;
  }
  return false;
}

export function parseSetupScreen(reply: Buffer): X11ScreenFormat | undefined {
  if (reply.length < 40 || reply[0] !== 1 || reply[28] === 0) return undefined;
  const vendorLen = reply.readUInt16LE(24);
  const formatCount = reply[29]!;
  const msbFirst = reply[30]! === 1;
  const formatsOffset = 40 + ((vendorLen + 3) & ~3);
  const screenOffset = formatsOffset + formatCount * 8;
  if (screenOffset + 40 > reply.length) return undefined;

  const root = reply.readUInt32LE(screenOffset);
  const width = reply.readUInt16LE(screenOffset + 20);
  const height = reply.readUInt16LE(screenOffset + 22);
  const rootVisual = reply.readUInt32LE(screenOffset + 32);
  const rootDepth = reply[screenOffset + 38]!;
  if (width < 1 || height < 1 || width * height * 3 > MAX_RGB_BYTES) return undefined;
  if (rootDepth !== 24 && rootDepth !== 32) return undefined;
  if (!has32BitFormat(reply, formatsOffset, formatCount, rootDepth)) return undefined;

  const masks = findRootVisualMasks(reply, screenOffset, rootVisual);
  return masks === undefined ? undefined : { root, width, height, msbFirst, ...masks };
}

function buildGetImageRequest(screen: X11ScreenFormat): Buffer {
  const req = Buffer.alloc(20);
  req[0] = X11_GET_IMAGE;
  req[1] = Z_PIXMAP;
  req.writeUInt16LE(5, 2);
  req.writeUInt32LE(screen.root, 4);
  req.writeUInt16LE(0, 8);
  req.writeUInt16LE(0, 10);
  req.writeUInt16LE(screen.width, 12);
  req.writeUInt16LE(screen.height, 14);
  req.writeUInt32LE(0xffff_ffff, 16);
  return req;
}

function hashX11Pixels(
  hash: crypto.Hash,
  data: Buffer,
  pixelCount: number,
  screen: X11ScreenFormat,
  scratch: Buffer,
): void {
  const { msbFirst, rShift, gShift, bShift } = screen;
  let offset = 0;
  while (offset < pixelCount) {
    const batch = Math.min(ROW_CHUNK_PIXELS, pixelCount - offset);
    let out = 0;
    for (let i = 0; i < batch; i += 1) {
      const byteOff = (offset + i) * 4;
      const px = msbFirst ? data.readUInt32BE(byteOff) : data.readUInt32LE(byteOff);
      scratch[out] = (px >>> rShift) & 0xff;
      scratch[out + 1] = (px >>> gShift) & 0xff;
      scratch[out + 2] = (px >>> bShift) & 0xff;
      out += 3;
    }
    hash.update(scratch.subarray(0, out));
    offset += batch;
  }
}

export interface X11CaptureDigestOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

class X11CaptureSession {
  private readonly socket: net.Socket;
  private readonly timer: NodeJS.Timeout;
  private readonly onAbort: () => void;
  private readonly scratch = Buffer.allocUnsafe(ROW_CHUNK_PIXELS * 3);
  private settled = false;
  private phase: "setup" | "reply-header" | "pixels" = "setup";
  private pending: Buffer = Buffer.alloc(0);
  private screen?: X11ScreenFormat;
  private remainingPixels = 0;
  private hash?: crypto.Hash;

  constructor(
    socketPath: string,
    display: string,
    private readonly opts: X11CaptureDigestOptions,
    private readonly resolve: (value: string | undefined) => void,
    private readonly reject: (error: Error) => void,
  ) {
    this.socket = net.createConnection({ path: socketPath });
    this.onAbort = () => this.finishError(new Error("X11 capture cancelled"));
    this.timer = setTimeout(
      () => this.finishError(new ObservationTimeoutError(`X11 capture timed out on ${display}`)),
      opts.timeoutMs,
    );
    opts.signal?.addEventListener("abort", this.onAbort, { once: true });
    this.socket.on("connect", () => this.sendHello());
    this.socket.on("data", (chunk: Buffer) => this.onData(chunk));
    this.socket.on("error", () => this.finishOk(undefined));
    this.socket.on("close", () => this.finishOk(undefined));
  }

  private cleanup(): boolean {
    if (this.settled) return false;
    this.settled = true;
    clearTimeout(this.timer);
    this.opts.signal?.removeEventListener("abort", this.onAbort);
    this.socket.destroy();
    return true;
  }

  private finishOk(value: string | undefined): void {
    if (this.cleanup()) this.resolve(value);
  }

  private finishError(error: Error): void {
    if (this.cleanup()) this.reject(error);
  }

  private sendHello(): void {
    const hello = Buffer.alloc(12);
    hello[0] = 0x6c;
    hello.writeUInt16LE(11, 2);
    this.socket.write(hello);
  }

  private consumePixels(chunk: Buffer): void {
    const availablePixels = Math.min(this.remainingPixels, Math.floor(chunk.length / 4));
    if (availablePixels > 0) {
      hashX11Pixels(this.hash!, chunk, availablePixels, this.screen!, this.scratch);
      this.remainingPixels -= availablePixels;
    }
    const consumedBytes = availablePixels * 4;
    this.pending = consumedBytes < chunk.length ? chunk.subarray(consumedBytes) : Buffer.alloc(0);
    if (this.remainingPixels === 0) {
      this.finishOk(this.hash!.digest("hex"));
    }
  }

  private advanceSetup(): boolean {
    if (this.pending.length < 8) return false;
    const total = 8 + this.pending.readUInt16LE(6) * 4;
    if (this.pending.length < total) return false;
    this.screen = parseSetupScreen(this.pending.subarray(0, total));
    this.pending = this.pending.subarray(total);
    if (this.screen === undefined) {
      this.finishOk(undefined);
      return false;
    }
    this.phase = "reply-header";
    this.socket.write(buildGetImageRequest(this.screen));
    return true;
  }

  private advanceReplyHeader(): void {
    if (this.pending.length < 32) return;
    const neededPixels = this.screen!.width * this.screen!.height;
    if (this.pending[0] !== 1 || this.pending.readUInt32LE(4) * 4 < neededPixels * 4) {
      this.finishOk(undefined);
      return;
    }
    this.remainingPixels = neededPixels;
    this.hash = crypto.createHash("sha256").update(`${this.screen!.width}x${this.screen!.height}\0`);
    this.phase = "pixels";
    const rest = this.pending.subarray(32);
    this.pending = Buffer.alloc(0);
    this.consumePixels(rest);
  }

  private onData(chunk: Buffer): void {
    if (this.settled) return;
    if (this.phase === "pixels" && this.pending.length === 0) {
      this.consumePixels(chunk);
      return;
    }
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    if (this.phase === "setup" && !this.advanceSetup()) return;
    if (this.phase === "reply-header") this.advanceReplyHeader();
    else if (this.phase === "pixels") this.consumePixels(this.pending);
  }
}

/**
 * Capture the root framebuffer directly over `/tmp/.X11-unix/X<n>` using X11
 * GetImage (ZPixmap) and return the exact same SHA-256 RGB8 digest that
 * `pngPixelDigest` produces. Returns `undefined` when the display socket is
 * absent or uses a non-standard pixel format so callers can fall back to the
 * external screenshot pipeline.
 */
export function captureX11RgbDigest(
  display: string,
  opts: X11CaptureDigestOptions,
): Promise<string | undefined> {
  const displayNum = parseDisplayNumber(display);
  if (opts.signal?.aborted) {
    return Promise.reject(new Error("X11 capture cancelled"));
  }
  if (opts.timeoutMs <= 0) {
    return Promise.reject(new ObservationTimeoutError(`X11 capture timed out on ${display}`));
  }
  const socketPath = `/tmp/.X11-unix/X${displayNum}`;
  return new Promise((resolve, reject) => {
    new X11CaptureSession(socketPath, display, opts, resolve, reject);
  });
}
