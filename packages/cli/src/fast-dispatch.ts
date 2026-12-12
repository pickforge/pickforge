import { createRequire } from "node:module";

/**
 * Parse a fixed set of `--flag value` and boolean flags from `args`.
 * Returns `undefined` for any unknown flag, help flag, missing value, or
 * duplicate option so the full Commander program handles edge cases and
 * error formatting identically.
 */
function parseFixedFlags(
  args: readonly string[],
  valueFlags: readonly string[],
  boolFlags: readonly string[] = [],
): Record<string, string | true> | undefined {
  const values = new Set(valueFlags);
  const bools = new Set(boolFlags);
  const parsed: Record<string, string | true> = Object.create(null);
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i]!;
    if (values.has(flag)) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-") || flag in parsed) {
        return undefined;
      }
      parsed[flag] = value;
      i += 1;
      continue;
    }
    if (bools.has(flag)) {
      if (flag in parsed) return undefined;
      parsed[flag] = true;
      continue;
    }
    return undefined;
  }
  return parsed;
}

async function dispatchBridge(rest: readonly string[]): Promise<number | undefined> {
  const opts = parseFixedFlags(rest, ["--session"]);
  const session = opts?.["--session"];
  if (typeof session !== "string") return undefined;
  const { runViewerBridge } = await import("./commands/viewer-bridge.js");
  return runViewerBridge({ session });
}

async function dispatchHost(rest: readonly string[]): Promise<number | undefined> {
  const opts = parseFixedFlags(rest, ["--session", "--binary", "--viewer-version"], ["--control"]);
  const session = opts?.["--session"];
  const binary = opts?.["--binary"];
  const viewerVersion = opts?.["--viewer-version"];
  if (typeof session !== "string" || typeof binary !== "string" || typeof viewerVersion !== "string") {
    return undefined;
  }
  const { runViewerHost } = await import("./commands/viewer-host.js");
  return runViewerHost({
    session,
    binary,
    viewerVersion,
    ...(opts?.["--control"] === true ? { control: true } : {}),
  });
}

async function dispatchWatchdog(rest: readonly string[]): Promise<number | undefined> {
  const opts = parseFixedFlags(rest, [
    "--session", "--lease", "--interval", "--vnc-pid", "--vnc-start-ticks", "--vnc-port",
  ]);
  const session = opts?.["--session"];
  const lease = opts?.["--lease"];
  if (typeof session !== "string" || typeof lease !== "string") return undefined;
  const { runTakeoverWatchdog } = await import("./commands/takeover.js");
  const interval = opts?.["--interval"];
  const vncPid = opts?.["--vnc-pid"];
  const vncStartTicks = opts?.["--vnc-start-ticks"];
  const vncPort = opts?.["--vnc-port"];
  return runTakeoverWatchdog({
    session,
    lease,
    ...(typeof interval === "string" ? { interval } : {}),
    ...(typeof vncPid === "string" ? { vncPid } : {}),
    ...(typeof vncStartTicks === "string" ? { vncStartTicks } : {}),
    ...(typeof vncPort === "string" ? { vncPort } : {}),
  });
}

function dispatchInternal(args: readonly string[]): Promise<number | undefined> {
  const [sub, ...rest] = args;
  if (sub === "viewer-bridge") return dispatchBridge(rest);
  if (sub === "viewer-host") return dispatchHost(rest);
  if (sub === "takeover-watchdog") return dispatchWatchdog(rest);
  return Promise.resolve(undefined);
}

/**
 * Handle `--version` and detached internal daemons without importing Commander,
 * `program.ts`, MCP server, or unrelated CLI commands (#226, #527).
 * Returns an exit code when handled, or `undefined` to fall through.
 */
export async function tryFastDispatch(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number | undefined> {
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-V")) {
    const require = createRequire(import.meta.url);
    const { version } = require("../package.json") as { version: string };
    console.log(version);
    return 0;
  }
  if (argv[0] === "internal") {
    return dispatchInternal(argv.slice(1));
  }
  return undefined;
}
