import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodePng, encodePng } from "@pickforge/lab-core";
import { imageContent } from "../src/context.js";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const dirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-inline-"));
  dirs.push(dir);
  return dir;
}

function makePatternPng(width: number, height: number): Buffer {
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      pixels[i] = (x * 13 + y * 7) & 255;
      pixels[i + 1] = (x * 5 + y * 17) & 255;
      pixels[i + 2] = (x ^ y) & 255;
      pixels[i + 3] = 255;
    }
  }
  return encodePng({ width, height, pixels });
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)) >>> 0, out.length - 4);
  return out;
}

/** Valid solid-color 1-bit grayscale PNG with arbitrary dimensions (tiny on disk). */
function makeOversizedValidPng(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 1; // 1-bit depth
  header[9] = 0; // grayscale
  const stride = Math.ceil(width / 8);
  const raw = Buffer.alloc(height * (stride + 1));
  return Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 1 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("imageContent inline options", () => {
  it("skips reading the file when inline=false", async () => {
    const readSpy = vi.spyOn(fs.promises, "readFile");
    const result = await imageContent("/nonexistent/never-read.png", { inline: false });
    expect(result).toEqual({ content: [], meta: { inlineImage: false } });
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("downscales only the inline preview while keeping the original file intact", async () => {
    const dir = makeTmpDir();
    const shotPath = path.join(dir, "full.png");
    const original = makePatternPng(640, 320);
    fs.writeFileSync(shotPath, original);

    const preview = await imageContent(shotPath, { maxInlineDimension: 160 });
    expect(preview.meta).toEqual({
      inlineImage: true,
      inlineSourceImageSize: { width: 640, height: 320 },
      inlineImageSize: { width: 160, height: 80 },
      inlineImageScale: { x: 0.25, y: 0.25 },
    });
    expect(preview.content).toHaveLength(1);
    const block = preview.content[0] as { type: string; data: string; mimeType: string };
    expect(block.type).toBe("image");
    expect(block.mimeType).toBe("image/png");

    const decoded = decodePng(Buffer.from(block.data, "base64"));
    expect(decoded.width).toBe(160);
    expect(decoded.height).toBe(80);
    expect(Buffer.from(block.data, "base64").length).toBeLessThan(original.length);
    // Original full-resolution PNG on disk is untouched.
    expect(fs.readFileSync(shotPath)).toEqual(original);
  });

  it("reports exact per-axis scales and source dimensions for extreme portrait rounding", async () => {
    const dir = makeTmpDir();
    const shotPath = path.join(dir, "portrait.png");
    const original = makePatternPng(100, 8000);
    fs.writeFileSync(shotPath, original);

    const preview = await imageContent(shotPath, { maxInlineDimension: 64 });
    expect(preview.meta).toEqual({
      inlineImage: true,
      inlineSourceImageSize: { width: 100, height: 8000 },
      inlineImageSize: { width: 1, height: 64 },
      inlineImageScale: { x: 1 / 100, y: 64 / 8000 },
    });
  });

  it("omits inline content with an explicit reason when resizing fails above the raster pixel cap", async () => {
    const dir = makeTmpDir();
    const shotPath = path.join(dir, "4k.png");
    const valid4k = makeOversizedValidPng(4096, 2160);
    fs.writeFileSync(shotPath, valid4k);

    const result = await imageContent(shotPath, { maxInlineDimension: 64 });
    expect(result.content).toEqual([]);
    expect(result.meta.inlineImage).toBe(false);
    expect(String(result.meta.inlineImageReason)).toContain("maxInlineDimension=64");
    expect(String(result.meta.inlineImageReason)).toContain(shotPath);
    // Disk artifact remains untouched.
    expect(fs.readFileSync(shotPath)).toEqual(valid4k);
  });

  it("keeps native dimensions without re-encoding when already within maxInlineDimension", async () => {
    const dir = makeTmpDir();
    const shotPath = path.join(dir, "small.png");
    const original = makePatternPng(120, 80);
    fs.writeFileSync(shotPath, original);

    const preview = await imageContent(shotPath, { maxInlineDimension: 256 });
    expect(preview.meta).toEqual({
      inlineImage: true,
      inlineSourceImageSize: { width: 120, height: 80 },
      inlineImageSize: { width: 120, height: 80 },
      inlineImageScale: { x: 1, y: 1 },
    });
    const block = preview.content[0] as { data: string };
    expect(Buffer.from(block.data, "base64")).toEqual(original);
  });
});
