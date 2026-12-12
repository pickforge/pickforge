import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import { ObservationTimeoutError, observationBudget, runCommand, type EnvLike } from "@pickforge/lab-core";
import { findOnPath } from "./util.js";

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const MAX_DIM = 16_384;
const MAX_RGB_BYTES = 64 * 1024 * 1024;
const MAX_INPROCESS_PNG_BYTES = 32 * 1024 * 1024;
const DEFAULT_DIGEST_TIMEOUT_MS = 20_000;

export interface PngImageSize {
  width: number;
  height: number;
}

export interface PixelDigestOptions {
  env?: EnvLike;
  timeoutMs?: number;
}

function pngError(path: string, detail: string): Error {
  return new Error(`Invalid PNG at ${path}: ${detail}`);
}

function crcOf(type: Buffer, data: Buffer): number {
  return zlib.crc32(data, zlib.crc32(type)) >>> 0;
}

/** IHDR width/height only. Bit depth and interlace are left to the raster tool. */
export async function readPngImageSize(filePath: string): Promise<PngImageSize> {
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw pngError(filePath, "not a regular file");
    if (stat.size < PNG_MAGIC.length + 25) throw pngError(filePath, "file too small to contain IHDR");
    const header = Buffer.alloc(PNG_MAGIC.length + 25);
    await handle.read(header, 0, header.length, 0);
    if (!header.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
      throw pngError(filePath, "missing PNG signature");
    }
    const length = header.readUInt32BE(PNG_MAGIC.length);
    const typeBuf = header.subarray(PNG_MAGIC.length + 4, PNG_MAGIC.length + 8);
    if (length !== 13 || typeBuf.toString("binary") !== "IHDR") {
      throw pngError(filePath, "IHDR must be first");
    }
    const data = header.subarray(PNG_MAGIC.length + 8, PNG_MAGIC.length + 21);
    const crc = header.readUInt32BE(PNG_MAGIC.length + 21);
    if (crc !== crcOf(typeBuf, data)) throw pngError(filePath, "bad IHDR checksum");
    const width = data.readUInt32BE(0);
    const height = data.readUInt32BE(4);
    if (width < 1 || height < 1 || width > MAX_DIM || height > MAX_DIM) {
      throw pngError(filePath, "unsupported PNG dimensions");
    }
    return { width, height };
  } finally {
    await handle.close();
  }
}

function unfilterSub(raw: Buffer, row: number, stride: number, channels: number): void {
  for (let x = channels; x < stride; x += 1) {
    raw[row + x] = (raw[row + x]! + raw[row + x - channels]!) & 0xff;
  }
}

function unfilterUp(raw: Buffer, row: number, stride: number): void {
  const prev = row - stride - 1;
  for (let x = 0; x < stride; x += 1) {
    raw[row + x] = (raw[row + x]! + raw[prev + x]!) & 0xff;
  }
}

function unfilterAverage(raw: Buffer, row: number, stride: number, channels: number, hasPrev: boolean): void {
  const prev = row - stride - 1;
  for (let x = 0; x < stride; x += 1) {
    const a = x >= channels ? raw[row + x - channels]! : 0;
    const b = hasPrev ? raw[prev + x]! : 0;
    raw[row + x] = (raw[row + x]! + ((a + b) >>> 1)) & 0xff;
  }
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const da = Math.abs(p - a);
  const db = Math.abs(p - b);
  const dc = Math.abs(p - c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

function unfilterPaeth(raw: Buffer, row: number, stride: number, channels: number, hasPrev: boolean): void {
  const prev = row - stride - 1;
  for (let x = 0; x < stride; x += 1) {
    const a = x >= channels ? raw[row + x - channels]! : 0;
    const b = hasPrev ? raw[prev + x]! : 0;
    const c = hasPrev && x >= channels ? raw[prev + x - channels]! : 0;
    raw[row + x] = (raw[row + x]! + paethPredictor(a, b, c)) & 0xff;
  }
}

function unfilterRow(
  raw: Buffer,
  row: number,
  stride: number,
  channels: number,
  hasPrev: boolean,
): boolean {
  const filter = raw[row - 1]!;
  if (filter === 0) return true;
  if (filter === 1) { unfilterSub(raw, row, stride, channels); return true; }
  if (filter === 2) { if (hasPrev) unfilterUp(raw, row, stride); return true; }
  if (filter === 3) { unfilterAverage(raw, row, stride, channels, hasPrev); return true; }
  if (filter === 4) { unfilterPaeth(raw, row, stride, channels, hasPrev); return true; }
  return false;
}

interface Rgb8PngHeader {
  width: number;
  height: number;
  channels: 3 | 4;
}

function parseRgb8Header(bytes: Buffer): Rgb8PngHeader | undefined {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) return undefined;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width < 1 || height < 1 || width > MAX_DIM || height > MAX_DIM) return undefined;
  if (width * height * 3 > MAX_RGB_BYTES) return undefined;
  if (bytes[24] !== 8 || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] !== 0) return undefined;
  const color = bytes[25]!;
  if (color !== 2 && color !== 6) return undefined;
  return { width, height, channels: color === 6 ? 4 : 3 };
}

function collectIdatChunks(bytes: Buffer): Buffer[] | undefined {
  const idat: Buffer[] = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const len = bytes.readUInt32BE(offset);
    if (offset + 12 + len > bytes.length) return undefined;
    const typeBuf = bytes.subarray(offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + len);
    if (bytes.readUInt32BE(offset + 8 + len) !== crcOf(typeBuf, data)) return undefined;
    const type = typeBuf.toString("ascii");
    if (type === "IDAT") idat.push(data);
    else if (type === "tRNS") return undefined;
    else if (type === "IEND") return idat.length > 0 ? idat : undefined;
    offset += 12 + len;
  }
  return undefined;
}

function stripAlphaRow(raw: Buffer, row: number, width: number, rgbRow: Buffer): void {
  for (let x = 0, s = row, d = 0; x < width; x += 1, s += 4, d += 3) {
    rgbRow[d] = raw[s]!;
    rgbRow[d + 1] = raw[s + 1]!;
    rgbRow[d + 2] = raw[s + 2]!;
  }
}

/**
 * In-process RGB8 SHA-256 digest for standard non-interlaced 8-bit RGB/RGBA
 * PNGs without tRNS, matching ImageMagick `-alpha off -depth 8 rgb:-` without
 * spawning a subprocess. Returns `undefined` for exotic formats so callers can
 * fall back to ImageMagick.
 */
export function tryInProcessPngRgbDigest(bytes: Buffer): string | undefined {
  const header = parseRgb8Header(bytes);
  if (header === undefined) return undefined;
  const idat = collectIdatChunks(bytes);
  if (idat === undefined) return undefined;
  const { width, height, channels } = header;
  const stride = width * channels;
  const expectedRaw = height * (stride + 1);
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(idat.length === 1 ? idat[0]! : Buffer.concat(idat), { maxOutputLength: expectedRaw });
  } catch {
    return undefined;
  }
  if (raw.length !== expectedRaw) return undefined;
  const hash = crypto.createHash("sha256").update(`${width}x${height}\0`);
  const rgbRow = channels === 4 ? Buffer.allocUnsafe(width * 3) : undefined;
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1) + 1;
    if (!unfilterRow(raw, row, stride, channels, y > 0)) return undefined;
    if (rgbRow === undefined) {
      hash.update(raw.subarray(row, row + stride));
    } else {
      stripAlphaRow(raw, row, width, rgbRow);
      hash.update(rgbRow);
    }
  }
  return hash.digest("hex");
}

async function readBoundedFile(filePath: string): Promise<Buffer | undefined> {
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_INPROCESS_PNG_BYTES) return undefined;
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buf, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === stat.size ? buf : buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function rasterTool(env: EnvLike): { cmd: string; args: (file: string) => string[] } | null {
  const pngFile = (file: string): string => `png:${file}`;
  if (findOnPath("convert", env) !== null) {
    return {
      cmd: "convert",
      args: (file) => ["-quiet", pngFile(file), "-alpha", "off", "-depth", "8", "rgb:-"],
    };
  }
  if (findOnPath("magick", env) !== null) {
    return {
      cmd: "magick",
      args: (file) => ["-quiet", pngFile(file), "-alpha", "off", "-depth", "8", "rgb:-"],
    };
  }
  return null;
}

/**
 * Pixel identity for wait comparisons: 8-bit RGB plus dimensions, ignoring
 * PNG timestamps and ancillary encoding. Decodes standard 8-bit RGB/RGBA PNGs
 * in-process and falls back to ImageMagick `convert` or `magick` for other
 * formats (e.g. 16-bit, palette, interlaced).
 */
export async function pngPixelDigest(
  filePath: string,
  opts: PixelDigestOptions = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DIGEST_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  observationBudget(deadline);
  const size = await readPngImageSize(filePath);
  const expected = size.width * size.height * 3;
  if (expected > MAX_RGB_BYTES) throw pngError(filePath, "raster too large");
  const bytes = await readBoundedFile(filePath);
  if (bytes !== undefined) {
    const fast = tryInProcessPngRgbDigest(bytes);
    if (fast !== undefined) return fast;
  }
  const env = opts.env ?? process.env;
  const tool = rasterTool(env);
  if (tool === null) {
    throw new Error(
      "Pixel wait requires ImageMagick `convert` or `magick` on PATH",
    );
  }
  const result = await runCommand(tool.cmd, tool.args(filePath), {
    env,
    timeoutMs: observationBudget(deadline),
    maxOutputBytes: expected,
    binary: true,
  });
  if (result.timedOut) {
    throw new ObservationTimeoutError(`timed out comparing ${filePath}`);
  }
  if (!result.ok || result.stdoutBuffer === undefined) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`ImageMagick failed to rasterize ${filePath}: ${detail}`);
  }
  if (result.stdoutBuffer.length !== expected) {
    throw pngError(
      filePath,
      `raster size ${result.stdoutBuffer.length} did not match ${size.width}x${size.height}`,
    );
  }
  return crypto
    .createHash("sha256")
    .update(`${size.width}x${size.height}\0`)
    .update(result.stdoutBuffer)
    .digest("hex");
}
