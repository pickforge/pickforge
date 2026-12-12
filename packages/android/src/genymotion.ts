import fs from "node:fs";
import path from "node:path";
import {
  isExecutableFile,
  isPidAlive,
  readPickforgeEnv,
  redactSecrets,
  runCommand,
  stopPid,
  type EnvLike,
  type RunCommandResult,
} from "@pickforge/lab-core";
import { assertSerial, resolveAdb } from "./adb.js";
import { findOnPath, sleep } from "./util.js";

/** Bound on read-only `gmtool admin list` probes. */
export const GMTOOL_LIST_TIMEOUT_MS = 15_000;
/** Bound on `gmtool admin start`, which can include a cold boot. */
export const GMTOOL_START_TIMEOUT_MS = 180_000;
/** Bound on `gmtool admin stop`. */
export const GMTOOL_STOP_TIMEOUT_MS = 60_000;
const ADB_CONNECT_TIMEOUT_MS = 10_000;
const PLAYER_EXIT_POLL_MS = 200;
const MAX_DEVICE_NAME_LENGTH = 128;
const MAX_ERROR_DETAIL_CHARS = 400;

/**
 * gmtool exit codes with a known cause. The rest fall back to the raw code.
 * See the gmtool reference in the Genymotion Desktop user guide.
 */
const GMTOOL_EXIT_HINTS: Record<number, string> = {
  4: "the virtualization engine does not respond; check KVM or VirtualBox",
  5: "the virtual device was not found; list devices with: gmtool admin list",
  7: "Genymotion needs a license or sign-in for this command; run: gmtool license info",
  14: "Genymotion needs a license or sign-in for this command; run: gmtool license info",
};

export type GenymotionDeviceState = "on" | "off" | "other";

export interface GenymotionDevice {
  name: string;
  state: GenymotionDeviceState;
  /** ADB serial (`host:port`); absent while the device is off. */
  serial?: string;
  uuid?: string;
}

export interface GenymotionToolOptions {
  env?: EnvLike;
  /** Explicit gmtool path; otherwise resolved from env and PATH. */
  gmtool?: string;
  signal?: AbortSignal;
}

export interface GenymotionStatus {
  gmtool: string | null;
  healthy: boolean;
  devices: GenymotionDevice[];
  /** Devices that are off, so a session can own them. */
  usableDevices: string[];
  error?: string;
}

export interface StartGenymotionOptions extends GenymotionToolOptions {
  deviceName: string;
  logPath: string;
  sdk?: string | null;
  timeoutMs?: number;
  /** Test seam: the /proc directory to scan for the player process. */
  procRoot?: string;
}

export interface GenymotionHandle {
  deviceName: string;
  serial: string;
  /** The Genymotion player process that runs the device. */
  pid: number;
  uuid?: string;
}

export interface StopGenymotionOptions extends GenymotionToolOptions {
  deviceName?: string;
  serial?: string;
  pid?: number;
  sdk?: string | null;
  timeoutMs?: number;
}

export class GenymotionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GenymotionError";
  }
}

export function assertGenymotionDeviceName(name: string): void {
  if (
    name.trim() === "" ||
    name.length > MAX_DEVICE_NAME_LENGTH ||
    name.startsWith("-") ||
    // oxlint-disable-next-line no-control-regex -- rejects control characters on purpose
    /[\u0000-\u001f\u007f]/.test(name)
  ) {
    throw new GenymotionError(
      `Invalid Genymotion device name "${name}": expected 1-${MAX_DEVICE_NAME_LENGTH} ` +
        "printable characters that do not start with '-'",
    );
  }
}

/** gmtool from BRONTES_GMTOOL_BIN / PICKFORGE_GMTOOL_BIN, else from PATH. */
export function resolveGmtool(env: EnvLike = process.env): string | null {
  const configured = readPickforgeEnv(env, "GMTOOL_BIN");
  if (configured !== undefined && configured !== "") {
    return isExecutableFile(configured) ? path.resolve(configured) : null;
  }
  return findOnPath("gmtool", env);
}

function requireGmtool(opts: GenymotionToolOptions): string {
  const gmtool = opts.gmtool ?? resolveGmtool(opts.env ?? process.env);
  if (gmtool === null) {
    throw new GenymotionError(
      "gmtool not found: install Genymotion Desktop and add its directory to PATH, " +
        "or set BRONTES_GMTOOL_BIN to the gmtool path",
    );
  }
  return gmtool;
}

function normalizeState(raw: string): GenymotionDeviceState {
  const value = raw.trim().toLowerCase();
  if (value === "on" || value === "running") return "on";
  if (value === "off" || value === "stopped") return "off";
  return "other";
}

function normalizeSerial(raw: string | undefined): string | undefined {
  const value = raw?.trim() ?? "";
  if (value === "" || value.startsWith("0.0.0.0")) return undefined;
  assertSerial(value);
  return value;
}

function splitRow(line: string): string[] {
  return line.split("|").map((cell) => cell.trim());
}

interface ListColumns {
  state: number;
  serial: number;
  name: number;
  uuid: number;
  count: number;
}

function findColumns(header: string[]): ListColumns | null {
  const lower = header.map((cell) => cell.toLowerCase());
  const state = lower.indexOf("state");
  const serial = lower.findIndex((cell) => cell.includes("serial"));
  const name = lower.indexOf("name");
  if (state < 0 || serial < 0 || name < 0) return null;
  return { state, serial, name, uuid: lower.indexOf("uuid"), count: header.length };
}

function parseRow(cells: string[], columns: ListColumns, line: string): GenymotionDevice {
  if (cells.length !== columns.count || cells[columns.name] === "") {
    throw new GenymotionError(`Malformed gmtool admin list row: ${line.trim()}`);
  }
  const device: GenymotionDevice = {
    name: cells[columns.name],
    state: normalizeState(cells[columns.state]),
  };
  const serial = normalizeSerial(cells[columns.serial]);
  if (serial !== undefined) device.serial = serial;
  const uuid = columns.uuid < 0 ? "" : cells[columns.uuid];
  if (uuid !== "") device.uuid = uuid;
  return device;
}

/**
 * Parses the `gmtool admin list` table (`State | ADB Serial | UUID | Name`).
 * Throws a GenymotionError on output without that header or with broken rows.
 */
export function parseGmtoolList(stdout: string): GenymotionDevice[] {
  const lines = stdout.split(/\r?\n/).filter((line) => line.includes("|"));
  const headerIndex = lines.findIndex((line) => findColumns(splitRow(line)) !== null);
  if (headerIndex < 0) {
    throw new GenymotionError("Unrecognized gmtool admin list output: no table header");
  }
  const columns = findColumns(splitRow(lines[headerIndex])) as ListColumns;
  return lines
    .slice(headerIndex + 1)
    .filter((line) => !/^[\s|+-]+$/.test(line))
    .map((line) => parseRow(splitRow(line), columns, line));
}

function describeFailure(args: readonly string[], result: RunCommandResult): string {
  const hint = result.code === null ? undefined : GMTOOL_EXIT_HINTS[result.code];
  const reason = result.timedOut
    ? "timed out"
    : `exited with code ${result.code ?? `signal ${result.signal ?? "unknown"}`}`;
  const output = redactSecrets(`${result.stderr}\n${result.stdout}`.trim()).slice(
    0,
    MAX_ERROR_DETAIL_CHARS,
  );
  const detail = output === "" ? "" : `: ${output}`;
  const suffix = hint === undefined ? "" : ` (${hint})`;
  return `gmtool ${args.join(" ")} ${reason}${suffix}${detail}`;
}

async function runGmtool(
  gmtool: string,
  args: string[],
  opts: GenymotionToolOptions & { timeoutMs: number },
): Promise<RunCommandResult> {
  const result = await runCommand(gmtool, args, {
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });
  if (!result.ok) {
    throw new GenymotionError(describeFailure(args, result));
  }
  return result;
}

export async function listGenymotionDevices(
  opts: GenymotionToolOptions = {},
): Promise<GenymotionDevice[]> {
  const gmtool = requireGmtool(opts);
  const result = await runGmtool(gmtool, ["admin", "list"], {
    ...opts,
    timeoutMs: GMTOOL_LIST_TIMEOUT_MS,
  });
  return parseGmtoolList(result.stdout);
}

/** Usable device names, sorted so selection is deterministic. */
export function usableGenymotionDevices(devices: readonly GenymotionDevice[]): string[] {
  return devices
    .filter((device) => device.state === "off")
    .map((device) => device.name)
    .sort((a, b) => a.localeCompare(b, "en"));
}

/** Probes gmtool without throwing; used by selection and diagnostics. */
export async function detectGenymotion(
  opts: GenymotionToolOptions = {},
): Promise<GenymotionStatus> {
  const gmtool = opts.gmtool ?? resolveGmtool(opts.env ?? process.env);
  if (gmtool === null) {
    return { gmtool: null, healthy: false, devices: [], usableDevices: [] };
  }
  try {
    const devices = await listGenymotionDevices({ ...opts, gmtool });
    return { gmtool, healthy: true, devices, usableDevices: usableGenymotionDevices(devices) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { gmtool, healthy: false, devices: [], usableDevices: [], error: redactSecrets(message) };
  }
}

function readCmdline(procRoot: string, pid: string): string[] {
  try {
    return fs.readFileSync(path.join(procRoot, pid, "cmdline"), "utf8").split("\0");
  } catch {
    return [];
  }
}

function vmNameAt(argv: readonly string[], index: number): string | undefined {
  const arg = argv[index];
  if (arg === "--vm-name") return argv[index + 1];
  return arg.startsWith("--vm-name=") ? arg.slice("--vm-name=".length) : undefined;
}

function namesVm(argv: readonly string[], keys: ReadonlySet<string>): boolean {
  return argv.some((_, index) => keys.has(vmNameAt(argv, index) ?? ""));
}

/**
 * Finds the Genymotion player process (`player --vm-name <name|uuid>`). The
 * session records its pid so liveness checks and the reaper can track it.
 */
export function findGenymotionPlayerPid(
  device: Pick<GenymotionDevice, "name" | "uuid">,
  procRoot = "/proc",
): number | undefined {
  const keys = new Set([device.name, ...(device.uuid === undefined ? [] : [device.uuid])]);
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return undefined;
  }
  const pids = entries
    .filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid)
    .sort((a, b) => Number(a) - Number(b));
  const match = pids.find((pid) => namesVm(readCmdline(procRoot, pid), keys));
  return match === undefined ? undefined : Number(match);
}

function appendLog(logPath: string, text: string): void {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, redactSecrets(text));
  } catch {
    // The log is evidence only; a write failure must not fail the session.
  }
}

async function connectAdb(serial: string, opts: StartGenymotionOptions): Promise<void> {
  if (!serial.includes(":")) return;
  const adb = resolveAdb({ sdk: opts.sdk, env: opts.env });
  const result = await runCommand(adb, ["connect", serial], {
    env: opts.env,
    timeoutMs: ADB_CONNECT_TIMEOUT_MS,
    signal: opts.signal,
  });
  appendLog(opts.logPath, `$ adb connect ${serial}\n${result.stdout}${result.stderr}\n`);
}

async function findStartedDevice(
  gmtool: string,
  opts: StartGenymotionOptions,
): Promise<GenymotionDevice> {
  const devices = await listGenymotionDevices({ ...opts, gmtool });
  const device = devices.find((entry) => entry.name === opts.deviceName);
  if (device?.state !== "on" || device.serial === undefined) {
    throw new GenymotionError(
      `Genymotion device "${opts.deviceName}" did not report a running ADB serial after start`,
    );
  }
  return device;
}

async function startAndInspect(
  gmtool: string,
  opts: StartGenymotionOptions,
): Promise<GenymotionDevice> {
  const args = ["admin", "start", opts.deviceName];
  try {
    const result = await runGmtool(gmtool, args, {
      ...opts,
      timeoutMs: opts.timeoutMs ?? GMTOOL_START_TIMEOUT_MS,
    });
    appendLog(opts.logPath, `$ gmtool ${args.join(" ")}\n${result.stdout}${result.stderr}\n`);
  } catch (error) {
    appendLog(opts.logPath, `$ gmtool ${args.join(" ")}\n${String(error)}\n`);
    throw error;
  }
  return findStartedDevice(gmtool, opts);
}

/**
 * Starts one existing Genymotion device, resolves its ADB serial and player
 * pid, and connects adb. On failure after start, it stops the device again.
 * Boot readiness stays with the caller (`waitForBoot`).
 */
export async function startGenymotionDevice(
  opts: StartGenymotionOptions,
): Promise<GenymotionHandle> {
  assertGenymotionDeviceName(opts.deviceName);
  const gmtool = requireGmtool(opts);
  const device = await startAndInspect(gmtool, opts).catch(async (error: unknown) => {
    await stopGenymotionDevice({ ...opts, gmtool, signal: undefined }).catch(() => false);
    throw error;
  });
  const serial = device.serial as string;
  try {
    const pid = findGenymotionPlayerPid(device, opts.procRoot);
    if (pid === undefined) {
      throw new GenymotionError(
        `Could not find the Genymotion player process for "${opts.deviceName}"`,
      );
    }
    await connectAdb(serial, opts);
    return { deviceName: opts.deviceName, serial, pid, ...(device.uuid === undefined ? {} : { uuid: device.uuid }) };
  } catch (error) {
    await stopGenymotionDevice({ ...opts, gmtool, serial, signal: undefined }).catch(() => false);
    throw error;
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await sleep(PLAYER_EXIT_POLL_MS);
  }
  return !isPidAlive(pid);
}

async function disconnectAdb(opts: StopGenymotionOptions): Promise<void> {
  if (opts.serial === undefined || !opts.serial.includes(":")) return;
  assertSerial(opts.serial);
  try {
    const adb = resolveAdb({ sdk: opts.sdk, env: opts.env });
    await runCommand(adb, ["disconnect", opts.serial], {
      env: opts.env,
      timeoutMs: ADB_CONNECT_TIMEOUT_MS,
    });
  } catch {
    // Best effort: a stale adb entry does not keep the device alive.
  }
}

async function requestStop(opts: StopGenymotionOptions): Promise<boolean> {
  if (opts.deviceName === undefined) return false;
  assertGenymotionDeviceName(opts.deviceName);
  const gmtool = opts.gmtool ?? resolveGmtool(opts.env ?? process.env);
  if (gmtool === null) return false;
  const result = await runCommand(gmtool, ["admin", "stop", opts.deviceName], {
    env: opts.env,
    timeoutMs: opts.timeoutMs ?? GMTOOL_STOP_TIMEOUT_MS,
  }).catch(() => null);
  return result?.ok === true;
}

/**
 * Stops a Genymotion device with `gmtool admin stop`, then waits for the
 * player to exit and signals it if it does not. Returns whether it is gone.
 */
export async function stopGenymotionDevice(opts: StopGenymotionOptions): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? GMTOOL_STOP_TIMEOUT_MS;
  const stopped = await requestStop(opts);
  await disconnectAdb(opts);
  if (opts.pid === undefined) return stopped;
  if (stopped && (await waitForExit(opts.pid, timeoutMs))) return true;
  return isPidAlive(opts.pid) ? stopPid(opts.pid) : true;
}
