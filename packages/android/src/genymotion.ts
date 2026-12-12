import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  identityIsAlive,
  isExecutableFile,
  isPidAlive,
  parseProcStat,
  pickforgeHome,
  readPickforgeEnv,
  readProcessStartTicks,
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
  /** The player's `/proc/<pid>/stat` start time, to detect PID reuse. */
  startTicks?: number;
  uuid?: string;
}

export interface StopGenymotionOptions extends GenymotionToolOptions {
  deviceName?: string;
  serial?: string;
  /**
   * The player this session started. When set, the device is stopped only
   * while this exact player still runs it.
   */
  pid?: number;
  startTicks?: number;
  uuid?: string;
  sdk?: string | null;
  timeoutMs?: number;
  /** Test seam: the /proc directory for player identity checks. */
  procRoot?: string;
}

export class GenymotionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GenymotionError";
  }
}

/** What a failed start still owns after its rollback also failed. */
export interface GenymotionPartialOwnership {
  deviceName: string;
  serial?: string;
  pid?: number;
  startTicks?: number;
  uuid?: string;
}

/**
 * A start failure. `ownership` is set when this process started the device
 * and could not stop it again, so a later cleanup must finish the stop.
 */
export class GenymotionStartError extends GenymotionError {
  readonly ownership?: GenymotionPartialOwnership;

  constructor(cause: unknown, ownership?: GenymotionPartialOwnership) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "GenymotionStartError";
    this.cause = cause;
    if (ownership !== undefined) this.ownership = ownership;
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

function readExe(procRoot: string, pid: string): string | undefined {
  try {
    return fs.readlinkSync(path.join(procRoot, pid, "exe")).replace(/ \(deleted\)$/, "");
  } catch {
    return undefined;
  }
}

function readStartTicks(procRoot: string, pid: string): number | undefined {
  if (procRoot === "/proc") return readProcessStartTicks(Number(pid));
  try {
    const stat = parseProcStat(fs.readFileSync(path.join(procRoot, pid, "stat"), "utf8"));
    return stat === undefined || stat.state === "Z" ? undefined : stat.startTicks;
  } catch {
    return undefined;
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

function realDir(file: string): string {
  try {
    return path.dirname(fs.realpathSync(file));
  } catch {
    return path.dirname(path.resolve(file));
  }
}

/**
 * Which executables count as the Genymotion player. By default it is the
 * `player` binary next to gmtool. BRONTES_GENYMOTION_PLAYER_BIN names a custom
 * player, such as a script, for unusual installs and tests.
 */
export interface GenymotionPlayerMatcher {
  gmtool?: string | null;
  env?: EnvLike;
}

function isPlayerProcess(exe: string | undefined, argv: readonly string[], matcher: GenymotionPlayerMatcher): boolean {
  const configured = readPickforgeEnv(matcher.env ?? process.env, "GENYMOTION_PLAYER_BIN");
  if (configured !== undefined && configured !== "") {
    const player = path.resolve(configured);
    return exe === player || (exe !== undefined && argv[1] === player);
  }
  if (exe === undefined || path.basename(exe) !== "player") return false;
  const gmtool = matcher.gmtool ?? resolveGmtool(matcher.env ?? process.env);
  return gmtool === null || path.dirname(exe) === realDir(gmtool);
}

function deviceKeys(device: Pick<GenymotionDevice, "name" | "uuid">): Set<string> {
  return new Set([device.name, ...(device.uuid === undefined ? [] : [device.uuid])]);
}

export interface GenymotionPlayerProcess {
  pid: number;
  startTicks?: number;
}

/**
 * Finds the Genymotion player process (`player --vm-name <name|uuid>`). The
 * executable must be the Genymotion player, so an unrelated process with a
 * `--vm-name` argument never matches. The session records the pid and start
 * time so liveness checks and teardown can detect PID reuse.
 */
export function findGenymotionPlayer(
  device: Pick<GenymotionDevice, "name" | "uuid">,
  procRoot = "/proc",
  matcher: GenymotionPlayerMatcher = {},
): GenymotionPlayerProcess | undefined {
  const keys = deviceKeys(device);
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return undefined;
  }
  const pids = entries
    .filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid)
    .sort((a, b) => Number(a) - Number(b));
  for (const pid of pids) {
    const argv = readCmdline(procRoot, pid);
    if (!namesVm(argv, keys) || !isPlayerProcess(readExe(procRoot, pid), argv, matcher)) continue;
    const startTicks = readStartTicks(procRoot, pid);
    return startTicks === undefined ? { pid: Number(pid) } : { pid: Number(pid), startTicks };
  }
  return undefined;
}

/** The pid of {@link findGenymotionPlayer}. */
export function findGenymotionPlayerPid(
  device: Pick<GenymotionDevice, "name" | "uuid">,
  procRoot = "/proc",
  matcher: GenymotionPlayerMatcher = {},
): number | undefined {
  return findGenymotionPlayer(device, procRoot, matcher)?.pid;
}

/**
 * Whether the recorded player still runs the device: same pid, same start
 * time, the Genymotion player executable, and a matching `--vm-name`.
 */
export function genymotionPlayerMatches(
  owner: { deviceName: string; uuid?: string; pid: number; startTicks?: number },
  procRoot = "/proc",
  matcher: GenymotionPlayerMatcher = {},
): boolean {
  const pid = String(owner.pid);
  if (owner.startTicks === undefined) {
    if (procRoot === "/proc" && !isPidAlive(owner.pid)) return false;
  } else if (readStartTicks(procRoot, pid) !== owner.startTicks) {
    return false;
  }
  const argv = readCmdline(procRoot, pid);
  return (
    namesVm(argv, deviceKeys({ name: owner.deviceName, uuid: owner.uuid })) &&
    isPlayerProcess(readExe(procRoot, pid), argv, matcher)
  );
}

interface ReservationOwner {
  pid: number;
  startTicks?: number;
  token: string;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function readReservationOwner(lockPath: string): ReservationOwner | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (typeof value !== "object" || value === null) return null;
    const { pid, startTicks, token } = value as Record<string, unknown>;
    if (typeof pid !== "number" || !Number.isInteger(pid) || typeof token !== "string") return null;
    return typeof startTicks === "number" ? { pid, startTicks, token } : { pid, token };
  } catch {
    return null;
  }
}

const MAX_RECLAIM_GENERATIONS = 16;

function cleanupReclaimArtifacts(lockPath: string, ownerToken: string, maxGen: number): void {
  fs.rmSync(`${lockPath}.${ownerToken}`, { force: true });
  for (let gen = 0; gen <= maxGen; gen += 1) {
    fs.rmSync(`${lockPath}.reclaim.${ownerToken}.${gen}`, { force: true });
  }
}

function claimReclaimGeneration(
  lockPath: string,
  ownerToken: string,
  tmp: string,
): number {
  for (let gen = 0; gen < MAX_RECLAIM_GENERATIONS; gen += 1) {
    const claimPath = `${lockPath}.reclaim.${ownerToken}.${gen}`;
    try {
      fs.linkSync(tmp, claimPath);
      return gen;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      const holder = readReservationOwner(claimPath);
      if (holder === null || identityIsAlive(holder.pid, holder.startTicks)) {
        return -1;
      }
    }
  }
  return -1;
}

/**
 * Removes a dead owner's lock with mutual exclusion and crash recovery.
 * Each reclaim generation is claimed atomically via hard-link; another
 * process only advances to the next generation once the previous reclaimer is
 * confirmed dead. At most one live process can therefore unlink `lockPath`
 * for `owner.token`, and an interrupted reclaimer or missing owner sentinel
 * never leaves the lock stuck.
 */
function breakStaleReservation(
  lockPath: string,
  owner: ReservationOwner,
  me: ReservationOwner,
): void {
  const tmp = `${lockPath}.reclaim.${owner.token}.${me.token}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(me), { flag: "wx", mode: 0o600 });
  try {
    const wonGen = claimReclaimGeneration(lockPath, owner.token, tmp);
    if (wonGen < 0) return;
    if (readReservationOwner(lockPath)?.token === owner.token) {
      fs.rmSync(lockPath, { force: true });
    }
    cleanupReclaimArtifacts(lockPath, owner.token, wonGen);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export interface GenymotionReservation {
  deviceName: string;
  lockPath: string;
  /** Idempotent. Removes the lock only while this reservation still owns it. */
  release: () => void;
}

export function genymotionReservationPath(deviceName: string, stateEnv: EnvLike = process.env): string {
  const key = createHash("sha256").update(deviceName).digest("hex").slice(0, 32);
  return path.join(pickforgeHome(stateEnv), "genymotion", "reservations", `${key}.lock`);
}

/**
 * Reserves a Genymotion device across processes while one session selects,
 * starts and records it. The lock is created atomically by linking a fully
 * written owner file. A lock whose owner process died is broken. Returns
 * undefined, without waiting, when a live process holds the device.
 */
export function reserveGenymotionDevice(
  deviceName: string,
  stateEnv: EnvLike = process.env,
): GenymotionReservation | undefined {
  assertGenymotionDeviceName(deviceName);
  const lockPath = genymotionReservationPath(deviceName, stateEnv);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const startTicks = readProcessStartTicks(process.pid);
  const owner: ReservationOwner = { pid: process.pid, token: randomUUID(), ...(startTicks === undefined ? {} : { startTicks }) };
  const sentinel = `${lockPath}.${owner.token}`;
  fs.writeFileSync(sentinel, JSON.stringify({ ...owner, deviceName }), { flag: "wx", mode: 0o600 });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.linkSync(sentinel, lockPath);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        fs.rmSync(sentinel, { force: true });
        throw error;
      }
      const current = readReservationOwner(lockPath);
      if (current === null || identityIsAlive(current.pid, current.startTicks)) break;
      breakStaleReservation(lockPath, current, owner);
      continue;
    }
    let released = false;
    return {
      deviceName,
      lockPath,
      release: () => {
        if (released) return;
        released = true;
        if (readReservationOwner(lockPath)?.token === owner.token) {
          fs.rmSync(lockPath, { force: true });
        }
        fs.rmSync(sentinel, { force: true });
      },
    };
  }
  fs.rmSync(sentinel, { force: true });
  return undefined;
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

/** Fails without side effects unless the device exists and is stopped. */
async function assertStillStopped(gmtool: string, opts: StartGenymotionOptions): Promise<void> {
  const devices = await listGenymotionDevices({ ...opts, gmtool });
  const device = devices.find((entry) => entry.name === opts.deviceName);
  if (device?.state !== "off") {
    throw new GenymotionStartError(
      `Genymotion device "${opts.deviceName}" is missing or no longer stopped`,
    );
  }
}

function throwIfCancelled(opts: StartGenymotionOptions): void {
  if (opts.signal?.aborted === true) {
    throw new GenymotionStartError(`Cancelled before starting Genymotion device "${opts.deviceName}"`);
  }
}

async function issueStart(gmtool: string, opts: StartGenymotionOptions): Promise<void> {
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
}

/** Stops a start this process just issued while holding the device reservation. */
async function stopOwnedStart(
  gmtool: string,
  opts: StartGenymotionOptions,
  owned: GenymotionPartialOwnership,
): Promise<boolean> {
  if (owned.pid === undefined) {
    const player = findGenymotionPlayer(
      { name: owned.deviceName, uuid: owned.uuid },
      opts.procRoot,
      { gmtool, env: opts.env },
    );
    if (player !== undefined) {
      owned.pid = player.pid;
      if (player.startTicks !== undefined) owned.startTicks = player.startTicks;
    }
  }
  const stopOpts: StopGenymotionOptions = { ...opts, ...owned, gmtool, signal: undefined };
  const stopped = await requestStop(stopOpts);
  await disconnectAdb(stopOpts);
  if (owned.pid === undefined) return stopped;
  const timeoutMs = opts.timeoutMs ?? GMTOOL_STOP_TIMEOUT_MS;
  if (stopped && (await waitForExit(owned.pid, timeoutMs))) return true;
  if (!isPidAlive(owned.pid)) return true;
  return identityIsAlive(owned.pid, owned.startTicks) ? stopPid(owned.pid) : true;
}

/** Stops a device this call started. Keeps ownership on the error if that fails. */
async function rollBack(
  gmtool: string,
  opts: StartGenymotionOptions,
  owned: GenymotionPartialOwnership,
  error: unknown,
): Promise<never> {
  const stopped = await stopOwnedStart(gmtool, opts, owned).catch(() => false);
  throw new GenymotionStartError(error, stopped ? undefined : owned);
}

/**
 * Starts one existing Genymotion device, resolves its ADB serial and player
 * process, and connects adb. The caller holds the device reservation
 * ({@link reserveGenymotionDevice}). The device must still be stopped, and
 * nothing is started once `signal` aborts. Only a start this call issued is
 * rolled back. A failed rollback leaves the ownership on the thrown
 * {@link GenymotionStartError}. Boot readiness stays with the caller.
 */
export async function startGenymotionDevice(
  opts: StartGenymotionOptions,
): Promise<GenymotionHandle> {
  assertGenymotionDeviceName(opts.deviceName);
  const gmtool = requireGmtool(opts);
  throwIfCancelled(opts);
  await assertStillStopped(gmtool, opts);
  throwIfCancelled(opts);
  const owned: GenymotionPartialOwnership = { deviceName: opts.deviceName };
  let device: GenymotionDevice;
  try {
    await issueStart(gmtool, opts);
    device = await findStartedDevice(gmtool, opts);
  } catch (error) {
    return rollBack(gmtool, opts, owned, error);
  }
  owned.serial = device.serial;
  if (device.uuid !== undefined) owned.uuid = device.uuid;
  try {
    const player = findGenymotionPlayer(device, opts.procRoot, { gmtool, env: opts.env });
    if (player === undefined) {
      throw new GenymotionError(
        `Could not find the Genymotion player process for "${opts.deviceName}"`,
      );
    }
    owned.pid = player.pid;
    if (player.startTicks !== undefined) owned.startTicks = player.startTicks;
    await connectAdb(device.serial as string, opts);
    return { ...owned, serial: device.serial as string, pid: player.pid };
  } catch (error) {
    return rollBack(gmtool, opts, owned, error);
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
 * player to exit and signals it if it does not. Returns whether cleanup is
 * complete. Requires a recorded `pid` to prove start-instance ownership:
 * without a `pid`, refuses destructive stop/disconnect by name and returns
 * `false` so callers retain the pending cleanup record. When a recorded player
 * is already dead or replaced by a different instance, nothing is stopped or
 * disconnected and the result is `true`.
 */
export async function stopGenymotionDevice(opts: StopGenymotionOptions): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? GMTOOL_STOP_TIMEOUT_MS;
  if (opts.pid === undefined) {
    return false;
  }
  if (opts.deviceName === undefined) return !isPidAlive(opts.pid);
  const owner = {
    deviceName: opts.deviceName,
    pid: opts.pid,
    ...(opts.uuid === undefined ? {} : { uuid: opts.uuid }),
    ...(opts.startTicks === undefined ? {} : { startTicks: opts.startTicks }),
  };
  if (!genymotionPlayerMatches(owner, opts.procRoot, { gmtool: opts.gmtool, env: opts.env })) {
    return true;
  }
  const stopped = await requestStop(opts);
  await disconnectAdb(opts);
  if (stopped && (await waitForExit(opts.pid, timeoutMs))) return true;
  if (!isPidAlive(opts.pid)) return true;
  // Signal the player only while it is still the recorded process.
  return identityIsAlive(opts.pid, opts.startTicks) ? stopPid(opts.pid) : true;
}
