import net from "node:net";
import path from "node:path";

export interface HyprlandSocketTarget {
  instance: string;
  xdgRuntimeDir: string;
}

const FALLBACK_ERRNO = new Set(["ENOENT", "ECONNREFUSED", "ENOTDIR", "ENOTSOCK", "EACCES"]);

export function hyprlandSocketPath(ctx: HyprlandSocketTarget): string {
  return path.join(ctx.xdgRuntimeDir, "hypr", ctx.instance, ".socket.sock");
}

/** Map supported hyprctl argv shapes to Hyprland's `.socket.sock` wire payload. */
export function buildHyprlandIpcPayload(args: readonly string[]): string | undefined {
  if (args.some((arg) => arg.includes("\0"))) return undefined;
  if (args.length === 2 && args[0] === "-j") return `j/${args[1]}`;
  if (args.length === 2 && args[0] === "eval") return `eval ${args[1]}`;
  if (args.length === 2 && args[0] === "--batch") return `[[BATCH]]${args[1]}`;
  if (args.length === 3 && (args[0] === "dispatch" || args[0] === "keyword")) {
    return `${args[0]} ${args[1]} ${args[2]}`;
  }
  return undefined;
}

function sendIpcPayload(
  socketPath: string,
  payload: string,
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let connected = false;

    const finish = (err?: Error, value?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err !== undefined) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new Error("hyprland ipc timed out"));
    }, timeoutMs);
    timer.unref();

    socket.on("connect", () => {
      connected = true;
      socket.end(payload, "utf8");
    });
    socket.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxOutputBytes) {
        finish(new Error("hyprland ipc output exceeded limit"));
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => {
      finish(undefined, Buffer.concat(chunks, total).toString("utf8"));
    });
    socket.on("close", () => {
      finish(new Error("hyprland ipc closed unexpectedly"));
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!connected && error.code !== undefined && FALLBACK_ERRNO.has(error.code)) {
        finish(undefined, undefined);
        return;
      }
      finish(error);
    });
  });
}

/**
 * Send one request directly over Hyprland's Unix IPC socket.
 * Returns `undefined` when the socket is absent or unsupported so callers fall
 * back to spawning `hyprctl` (preserving test shims).
 */
export function tryHyprlandIpc(
  ctx: HyprlandSocketTarget,
  args: readonly string[],
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<string | undefined> {
  const payload = buildHyprlandIpcPayload(args);
  if (payload === undefined) return Promise.resolve(undefined);
  return sendIpcPayload(hyprlandSocketPath(ctx), payload, timeoutMs, maxOutputBytes);
}

function hasUnbalancedBrackets(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 91) {
      depth += 1;
    } else if (ch === 93) {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

/**
 * Send multiple simple commands in a single `[[BATCH]]` IPC request when the
 * socket is available and no command contains `;`, `\n`, `\r`, `\0`, or
 * unbalanced `[` / `]` (which Hyprland's batch splitter treats as group delimiters).
 * Returns `undefined` when direct IPC is unavailable or batching does not apply.
 */
export async function tryHyprlandBatch(
  ctx: HyprlandSocketTarget,
  commands: readonly string[],
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<boolean | undefined> {
  if (commands.length < 2) return undefined;
  if (commands.some((cmd) => /[;\n\r\0]/.test(cmd) || hasUnbalancedBrackets(cmd))) return undefined;
  let reply: string | undefined;
  try {
    reply = await tryHyprlandIpc(ctx, ["--batch", commands.join(";")], timeoutMs, maxOutputBytes);
  } catch {
    return false;
  }
  if (reply === undefined) return undefined;
  const lines = reply
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.length === commands.length && lines.every((line) => line === "ok");
}
