import fs from "node:fs";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  decodePng,
  encodePng,
  resolveRunStorage,
  sanitizeErrorText,
  readProjectFileBounded,
  observationBudget,
  readOwnedRunFile,
  readPickforgeEnv,
  resolveConfinedPath,
  resolveRunnableSession,
  resolveScreenshotTarget as resolveTarget,
  type EnvLike,
  type PngRaster,
  type RunnableSessionType,
  type ScreenshotTarget,
  type SessionRecord,
} from "@pickforge/lab-core";

export {
  captureRunArtifact,
  captureToTarget,
  requireDisplay,
  type RunnableSessionType,
  type ScreenshotTarget,
} from "@pickforge/lab-core";

const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_DOWNSCALE_SOURCE_BYTES = 8 * 1024 * 1024;
export const MIN_INLINE_DIMENSION = 64;
export const MAX_INLINE_DIMENSION = 4096;

export interface ViewerLauncher {
  available(env: EnvLike): Promise<boolean>;
  launch(sessionId: string, env: EnvLike): Promise<import("@pickforge/lab-desktop-linux").NativeViewerHostIdentity | undefined>;
}

export interface CreateMcpServerOptions {
  projectDir?: string;
  env?: EnvLike;
  viewerLauncher?: ViewerLauncher;
}

export interface ServerContext {
  projectDir: string;
  env: EnvLike;
  viewerLauncher?: ViewerLauncher;
}

export function resolveContext(
  opts: CreateMcpServerOptions = {},
): ServerContext {
  const env = opts.env ?? process.env;
  const projectDir = path.resolve(
    opts.projectDir ?? readPickforgeEnv(env, "PROJECT_DIR") ?? process.cwd(),
  );
  return { projectDir, env, viewerLauncher: opts.viewerLauncher };
}

export interface ToolReport {
  data?: Record<string, unknown>;
  errors?: string[];
  extraContent?: CallToolResult["content"];
  evidenceStatus?: "ok" | "error" | "timeout" | "cancelled";
}

export function reportResult(report: ToolReport): CallToolResult {
  const errors = (report.errors ?? []).map((error) => sanitizeErrorText(error));
  const body: Record<string, unknown> = { ok: errors.length === 0 };
  for (const [key, value] of Object.entries(report.data ?? {})) {
    if (key !== "ok" && key !== "errors") {
      body[key] = value;
    }
  }
  body.errors = errors;
  const content: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(body, null, 2) },
    ...(report.extraContent ?? []),
  ];
  return errors.length === 0 ? { content } : { content, isError: true };
}

export async function runTool(
  fn: () => Promise<ToolReport>,
): Promise<CallToolResult> {
  try {
    return reportResult(await fn());
  } catch (error) {
    return reportResult({
      errors: [error instanceof Error ? error.message : String(error)],
    });
  }
}

export interface InlineImage {
  content: CallToolResult["content"];
  meta: Record<string, unknown>;
}

export interface InlineImageOptions {
  /** When false, skip reading and base64-encoding the image into tool output. */
  inline?: boolean;
  /** Downscale the inline preview so its longest side fits within this pixel bound. */
  maxInlineDimension?: number;
}

interface BoxBounds {
  sx0: number;
  sx1: number;
  sy0: number;
  sy1: number;
}

function averageBoxPixel(
  src: PngRaster,
  box: BoxBounds,
  dst: Buffer,
  offset: number,
): void {
  let r = 0, g = 0, b = 0, a = 0;
  const count = (box.sy1 - box.sy0) * (box.sx1 - box.sx0);
  for (let sy = box.sy0; sy < box.sy1; sy += 1) {
    const rowBase = sy * src.width * 4;
    for (let sx = box.sx0; sx < box.sx1; sx += 1) {
      const i = rowBase + sx * 4;
      r += src.pixels[i]!;
      g += src.pixels[i + 1]!;
      b += src.pixels[i + 2]!;
      a += src.pixels[i + 3]!;
    }
  }
  dst[offset] = Math.round(r / count);
  dst[offset + 1] = Math.round(g / count);
  dst[offset + 2] = Math.round(b / count);
  dst[offset + 3] = Math.round(a / count);
}

function downscaleBoxRgba(src: PngRaster, dstW: number, dstH: number): PngRaster {
  const dst = Buffer.alloc(dstW * dstH * 4);
  for (let y = 0; y < dstH; y += 1) {
    const sy0 = Math.floor((y * src.height) / dstH);
    const sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * src.height) / dstH));
    for (let x = 0; x < dstW; x += 1) {
      const sx0 = Math.floor((x * src.width) / dstW);
      const sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * src.width) / dstW));
      averageBoxPixel(src, { sx0, sx1, sy0, sy1 }, dst, (y * dstW + x) * 4);
    }
  }
  return { width: dstW, height: dstH, pixels: dst };
}

function inlineSizeExceeded(size: number, filePath: string): InlineImage {
  return {
    content: [],
    meta: {
      inlineImage: false,
      inlineImageReason:
        `image is ${size} bytes, over the ` +
        `${MAX_INLINE_IMAGE_BYTES} byte inline limit; read it from ${filePath}`,
    },
  };
}

function buildDownscaledInline(
  raw: Buffer,
  maxDim: number,
  filePath: string,
): InlineImage {
  const raster = decodePng(raw);
  const sourceSize = { width: raster.width, height: raster.height };
  const longest = Math.max(raster.width, raster.height);
  if (longest <= maxDim) {
    if (raw.length > MAX_INLINE_IMAGE_BYTES) return inlineSizeExceeded(raw.length, filePath);
    return {
      content: [{ type: "image", data: raw.toString("base64"), mimeType: "image/png" }],
      meta: {
        inlineImage: true,
        inlineSourceImageSize: sourceSize,
        inlineImageSize: sourceSize,
        inlineImageScale: { x: 1, y: 1 },
      },
    };
  }
  const factor = maxDim / longest;
  const dstW = Math.max(1, Math.round(raster.width * factor));
  const dstH = Math.max(1, Math.round(raster.height * factor));
  const preview = encodePng(downscaleBoxRgba(raster, dstW, dstH));
  if (preview.length > MAX_INLINE_IMAGE_BYTES) {
    return inlineSizeExceeded(preview.length, filePath);
  }
  return {
    content: [{ type: "image", data: preview.toString("base64"), mimeType: "image/png" }],
    meta: {
      inlineImage: true,
      inlineSourceImageSize: sourceSize,
      inlineImageSize: { width: dstW, height: dstH },
      inlineImageScale: { x: dstW / raster.width, y: dstH / raster.height },
    },
  };
}

export async function imageContent(
  filePath: string,
  opts: InlineImageOptions = {},
): Promise<InlineImage> {
  if (opts.inline === false) {
    return { content: [], meta: { inlineImage: false } };
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return {
      content: [],
      meta: {
        inlineImage: false,
        inlineImageReason: `image file not readable: ${filePath}`,
      },
    };
  }
  const maxDim = opts.maxInlineDimension;
  if (maxDim !== undefined) {
    if (stat.size > MAX_DOWNSCALE_SOURCE_BYTES) {
      return inlineSizeExceeded(stat.size, filePath);
    }
    const raw = await fs.promises.readFile(filePath);
    try {
      return buildDownscaledInline(raw, maxDim, filePath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        content: [],
        meta: {
          inlineImage: false,
          inlineImageReason:
            `image could not be resized to maxInlineDimension=${maxDim} (${detail}); read it from ${filePath}`,
        },
      };
    }
  }
  if (stat.size > MAX_INLINE_IMAGE_BYTES) {
    return inlineSizeExceeded(stat.size, filePath);
  }
  const data = await fs.promises.readFile(filePath);
  return {
    content: [
      { type: "image", data: data.toString("base64"), mimeType: "image/png" },
    ],
    meta: { inlineImage: true },
  };
}

export async function resolveSessionRecord(
  ctx: ServerContext,
  type: RunnableSessionType,
  id: string | undefined,
): Promise<SessionRecord> {
  return resolveRunnableSession(type, id, {
    env: ctx.env,
    projectDir: ctx.projectDir,
    consumerLabel: "tool",
    createHint: `create one with the session_create tool (type "${type}")`,
    selectHint: 'pick one with the "session" argument',
  });
}

export async function resolveProjectPath(
  ctx: ServerContext,
  requestedPath: string,
): Promise<string> {
  return resolveConfinedPath({
    baseDir: ctx.projectDir,
    requestedPath,
    errorMessage:
      `Refusing to use a working directory outside the project directory: ${requestedPath}`,
  });
}

export interface ScreenshotTargetArgs {
  out?: string;
  runSlug?: string;
}

export async function resolveScreenshotTarget(
  ctx: ServerContext,
  args: ScreenshotTargetArgs,
  defaultSlug: string,
  sessionId?: string,
): Promise<ScreenshotTarget> {
  return resolveTarget({
    projectDir: ctx.projectDir,
    out: args.out,
    outBaseDir: ctx.projectDir,
    runSlug: args.runSlug,
    defaultSlug,
    sessionId,
    conflictError: 'Use either "out" or "runSlug", not both',
    env: ctx.env,
  });
}

function screenshotNameInRun(runDir: string, requestedPath: string): string | undefined {
  const relative = path.relative(path.resolve(runDir, "screenshots"), path.resolve(requestedPath));
  if (relative.startsWith("..") || path.isAbsolute(relative) || relative.includes(path.sep)) {
    return undefined;
  }
  if (!/^[A-Za-z0-9._-]+\.png$/.test(relative)) return undefined;
  return relative;
}

export async function resolveWaitBaseline(
  ctx: ServerContext,
  requestedPath: string,
  deadline: number = Date.now() + 10_000,
): Promise<Buffer> {
  observationBudget(deadline);
  const refusal =
    `Refusing to read wait baseline outside the project directory or a verified run screenshot: ${requestedPath}`;
  const resolved = path.resolve(ctx.projectDir, requestedPath);
  const relative = path.relative(path.resolve(ctx.projectDir), resolved);
  if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    return readProjectFileBounded(ctx.projectDir, resolved, deadline);
  }
  const storage = await resolveRunStorage(ctx.projectDir, ctx.env);
  observationBudget(deadline);
  const runId = path.relative(storage.runsDir, resolved).split(path.sep)[0]!;
  const name = screenshotNameInRun(path.join(storage.runsDir, runId), resolved);
  if (runId === ".." || name === undefined) throw new Error(refusal);
  return readOwnedRunFile(ctx.projectDir, runId, "screenshots", name, ctx.env, deadline);
}
