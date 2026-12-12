import { spawn, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 2_000;
const POLL_INTERVAL_MS = 50;

export interface RunCommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  cleanEnv?: boolean;
  timeoutMs?: number;
  killGraceMs?: number;
  maxOutputBytes?: number;
  check?: boolean;
  input?: string;
  binary?: boolean;
  signal?: AbortSignal;
}

export interface RunCommandResult {
  ok: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stdoutBuffer?: Buffer;
  stderr: string;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export class CommandError extends Error {
  readonly result: RunCommandResult;

  constructor(cmd: string, args: readonly string[], result: RunCommandResult) {
    const reason =
      result.code !== null
        ? `exited with code ${result.code}`
        : `killed with signal ${result.signal ?? "unknown"}`;
    super(
      `Command failed (${reason}${result.timedOut ? ", timed out" : ""}): ` +
        `${cmd} ${args.join(" ")}`,
    );
    this.name = "CommandError";
    this.result = result;
  }
}

function resolveEnv(opts: {
  env?: Record<string, string | undefined>;
  cleanEnv?: boolean;
}): NodeJS.ProcessEnv {
  if (opts.cleanEnv) {
    return (opts.env ?? {}) as NodeJS.ProcessEnv;
  }
  return { ...process.env, ...opts.env } as NodeJS.ProcessEnv;
}

export function runCommand(
  cmd: string,
  args: readonly string[],
  opts: RunCommandOptions & { binary: true },
): Promise<RunCommandResult & { stdoutBuffer: Buffer }>;
export function runCommand(
  cmd: string,
  args: readonly string[],
  opts?: RunCommandOptions,
): Promise<RunCommandResult>;
export function runCommand(
  cmd: string,
  args: readonly string[],
  opts: RunCommandOptions = {},
): Promise<RunCommandResult> {
  if (opts.signal?.aborted) {
    const state = createCommandRunState();
    state.aborted = true;
    const result = buildCommandResult(state, opts, opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, null, null);
    return opts.check ? Promise.reject(new Error("Command cancelled")) : Promise.resolve(result);
  }
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: resolveEnv(opts),
    shell: false,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return observeSpawnedCommand(child as PipedChild, cmd, args, opts);
}

type PipedChild = ChildProcess & {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
};

function collectBoundedChunk(
  chunks: Buffer[],
  counted: number,
  chunk: Buffer,
  maxBytes: number,
): number {
  if (counted >= maxBytes) return counted + chunk.length;
  const remaining = maxBytes - counted;
  chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
  return counted + chunk.length;
}

function killProcessTree(child: PipedChild, signal: NodeJS.Signals): void {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // fall through to direct kill
    }
  }
  try {
    child.kill(signal);
  } catch {
    // already gone
  }
}

interface CommandRunState {
  stdoutChunks: Buffer[];
  stderrChunks: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  timedOut: boolean;
  aborted: boolean;
  stopping: boolean;
  removeAbort?: () => void;
  settled: boolean;
  exited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  timers: NodeJS.Timeout[];
}

function createCommandRunState(): CommandRunState {
  return {
    stdoutChunks: [],
    stderrChunks: [],
    stdoutBytes: 0,
    stderrBytes: 0,
    timedOut: false,
    aborted: false,
    stopping: false,
    settled: false,
    exited: false,
    exitCode: null,
    exitSignal: null,
    timers: [],
  };
}

function buildCommandResult(
  state: CommandRunState,
  opts: RunCommandOptions,
  maxBytes: number,
  code: number | null,
  signal: NodeJS.Signals | null,
): RunCommandResult {
  const stdoutBuffer = Buffer.concat(state.stdoutChunks);
  const result: RunCommandResult = {
    ok: code === 0 && !state.timedOut && !state.aborted,
    code,
    signal,
    stdout: opts.binary ? "" : stdoutBuffer.toString("utf8"),
    stderr: Buffer.concat(state.stderrChunks).toString("utf8"),
    timedOut: state.timedOut,
    stdoutTruncated: state.stdoutBytes > maxBytes,
    stderrTruncated: state.stderrBytes > maxBytes,
  };
  if (opts.binary) {
    result.stdoutBuffer = stdoutBuffer;
  }
  return result;
}

interface CommandSettlement {
  cmd: string;
  args: readonly string[];
  opts: RunCommandOptions;
  resolve: (result: RunCommandResult) => void;
  reject: (error: unknown) => void;
}

function settleCommand(
  state: CommandRunState,
  settlement: CommandSettlement,
  result: RunCommandResult,
): void {
  if (state.settled) return;
  state.settled = true;
  for (const timer of state.timers) clearTimeout(timer);
  state.removeAbort?.();
  if (settlement.opts.check && !result.ok) {
    settlement.reject(state.aborted ? new Error("Command cancelled") : new CommandError(settlement.cmd, settlement.args, result));
    return;
  }
  settlement.resolve(result);
}

function terminateCommand(
  child: PipedChild,
  state: CommandRunState,
  killGraceMs: number,
  settle: (result: RunCommandResult) => void,
  build: (code: number | null, signal: NodeJS.Signals | null) => RunCommandResult,
): void {
  if (state.stopping || state.settled) return;
  state.stopping = true;
  killProcessTree(child, "SIGTERM");
  if (state.settled) return;
  state.timers.push(setTimeout(() => {
    if (state.settled) return;
    killProcessTree(child, "SIGKILL");
    if (state.settled) return;
    state.timers.push(setTimeout(() => {
      if (state.settled) return;
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      settle(build(state.exitCode, state.exited ? state.exitSignal : "SIGKILL"));
    }, killGraceMs));
  }, killGraceMs));
}

function observeSpawnedCommand(
  child: PipedChild,
  cmd: string,
  args: readonly string[],
  opts: RunCommandOptions,
): Promise<RunCommandResult> {
  return new Promise((resolve, reject) => {
    const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const state = createCommandRunState();
    const build = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): RunCommandResult => buildCommandResult(state, opts, maxBytes, code, signal);
    const settlement: CommandSettlement = { cmd, args, opts, resolve, reject };
    const settle = (result: RunCommandResult): void =>
      settleCommand(state, settlement, result);

    child.stdout.on("data", (chunk: Buffer) => {
      state.stdoutBytes = collectBoundedChunk(
        state.stdoutChunks,
        state.stdoutBytes,
        chunk,
        maxBytes,
      );
    });
    child.stderr.on("data", (chunk: Buffer) => {
      state.stderrBytes = collectBoundedChunk(
        state.stderrChunks,
        state.stderrBytes,
        chunk,
        maxBytes,
      );
    });

    if (opts.timeoutMs !== undefined) {
      state.timers.push(setTimeout(() => {
        if (state.settled) return;
        state.timedOut = true;
        terminateCommand(child, state, killGraceMs, settle, build);
      }, opts.timeoutMs));
    }

    child.on("error", (error) => {
      if (state.settled) return;
      state.settled = true;
      for (const timer of state.timers) clearTimeout(timer);
      state.removeAbort?.();
      reject(state.aborted ? new Error("Command cancelled") : error);
    });
    child.on("exit", (code, signal) => {
      state.exited = true;
      state.exitCode = code;
      state.exitSignal = signal;
    });
    child.on("close", (code, signal) => {
      settle(build(code, signal));
    });
    child.stdin.on("error", () => {
      // child exited before consuming stdin (EPIPE); output collection continues
    });
    if (opts.signal) {
      const signal = opts.signal;
      const abort = (): void => {
        if (state.settled) return;
        state.aborted = true;
        terminateCommand(child, state, killGraceMs, settle, build);
      };
      state.removeAbort = () => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    }
    if (opts.input !== undefined && !state.aborted) {
      child.stdin.write(opts.input);
    }
    child.stdin.end();
  });
}

export interface StartDaemonOptions {
  logDir: string;
  name?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  cleanEnv?: boolean;
  /** Open a writable stdin pipe to the detached child instead of `"ignore"` (#369). */
  stdinPipe?: boolean;
}

export interface DaemonHandle {
  pid: number;
  logPath: string;
}

export interface OwnedDaemonHandle extends DaemonHandle {
  child: ChildProcess;
  release(): void;
}

export function startDaemon(
  cmd: string,
  args: readonly string[],
  opts: StartDaemonOptions & { owned: true },
): Promise<OwnedDaemonHandle>;
export function startDaemon(
  cmd: string,
  args: readonly string[],
  opts: StartDaemonOptions,
): Promise<DaemonHandle>;

export async function startDaemon(
  cmd: string,
  args: readonly string[],
  opts: StartDaemonOptions & { owned?: boolean },
): Promise<DaemonHandle | OwnedDaemonHandle> {
  await fs.promises.mkdir(opts.logDir, { recursive: true });
  const name = opts.name ?? path.basename(cmd);
  const logPath = path.join(opts.logDir, `${name}.log`);
  const fd = fs.openSync(logPath, "a");

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: resolveEnv(opts),
      shell: false,
      detached: true,
      stdio: [opts.stdinPipe === true ? "pipe" : "ignore", fd, fd],
    });
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }

  return new Promise<DaemonHandle | OwnedDaemonHandle>((resolve, reject) => {
    const onSpawn = (): void => {
      cleanup();
      if (child.pid === undefined) {
        reject(new Error(`Failed to start daemon: ${cmd}`));
        return;
      }
      if (opts.owned === true) {
        let released = false;
        resolve({
          pid: child.pid,
          logPath,
          child,
          release: () => {
            if (released) return;
            released = true;
            child.unref();
          },
        });
      } else {
        child.unref();
        resolve({ pid: child.pid, logPath });
      }
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      child.off("spawn", onSpawn);
      child.off("error", onError);
      fs.closeSync(fd);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

const OWNED_GROUP_CONFIRM_TIMEOUT_MS = 2_000;
const OWNED_GROUP_POLL_INTERVAL_MS = 20;

function ownedDaemonExited(daemon: OwnedDaemonHandle): boolean {
  return daemon.child.exitCode !== null || daemon.child.signalCode !== null;
}

/**
 * Signal an owned daemon's whole process group rather than the daemon process
 * alone, falling back to a direct child kill only if the group signal fails.
 * `startDaemon` spawns detached, so the daemon's pid doubles as its group id
 * and every child it forks without `setsid` is a member.
 */
function killOwnedDaemonGroup(
  daemon: OwnedDaemonHandle,
  signal: NodeJS.Signals,
): void {
  try {
    process.kill(-daemon.pid, signal);
    return;
  } catch {
    // Group signal failed (already gone, or unsupported); fall through so the
    // daemon itself is at least reaped.
  }
  try {
    daemon.child.kill(signal);
  } catch {
    // already gone
  }
}

async function confirmOwnedGroupGone(pgid: number): Promise<boolean> {
  const deadline = Date.now() + OWNED_GROUP_CONFIRM_TIMEOUT_MS;
  while (isProcessGroupAlive(pgid)) {
    if (Date.now() >= deadline) return false;
    await sleep(OWNED_GROUP_POLL_INTERVAL_MS);
  }
  return true;
}

/**
 * Stop an owned daemon whose `/proc`-backed identity has not been captured (or
 * never will be, because it died during startup), and confirm no member of its
 * process group survives. Returns true only once the group is empty, so a
 * daemon that forked before dying can never be reported as cleaned up.
 *
 * `daemon.pid` is used as a process-group id without a verified
 * `ProcessIdentity`, which is only safe in one of two ways, for different
 * reasons:
 *
 * - Not yet exited: safe by construction. There is no `await` between the exit
 *   check and the group signal, so no event-loop turn runs in between and the
 *   pid cannot be reaped and recycled inside that synchronous gap. Keep this
 *   branch synchronous.
 * - Already exited: NOT provably safe against pid reuse. libuv reaps a child on
 *   SIGCHLD independently of the handle we hold, so by the time `exitCode` is
 *   non-null the pid is reusable in principle. This is a bounded, accepted
 *   residual risk on a startup-only path where, by construction, no verified
 *   identity is obtainable. The `isProcessGroupAlive` pre-check avoids
 *   signalling a group that is already empty but does not close the gap.
 *
 * A leader closing after SIGTERM does not prove its group is empty. Surviving
 * members keep the original group id reserved after the leader exits, so they
 * still require group SIGKILL escalation before confirmation.
 *
 * Callers with a verified `ProcessIdentity` must use `stopProcessGroupVerified`
 * instead, which refuses a reused pid outright.
 */
export async function stopOwnedDaemonGroup(
  daemon: OwnedDaemonHandle,
): Promise<boolean> {
  try {
    if (ownedDaemonExited(daemon)) {
      if (isProcessGroupAlive(daemon.pid)) {
        killOwnedDaemonGroup(daemon, "SIGKILL");
      }
    } else {
      const closed = new Promise<void>((resolve) => {
        daemon.child.once("close", () => resolve());
      });
      // No `await` between the exit check above and this signal: see the doc
      // comment for why that is what keeps this branch safe.
      killOwnedDaemonGroup(daemon, "SIGTERM");
      const exitedInTime = await Promise.race([
        closed.then(() => true),
        sleep(OWNED_GROUP_CONFIRM_TIMEOUT_MS).then(() => false),
      ]);
      if (!exitedInTime || isProcessGroupAlive(daemon.pid)) {
        killOwnedDaemonGroup(daemon, "SIGKILL");
        await closed;
      }
    }
    return await confirmOwnedGroupGone(daemon.pid);
  } catch {
    return false;
  } finally {
    daemon.release();
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

export async function stopPid(
  pid: number,
  opts: { timeoutMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  if (!isPidAlive(pid)) return true;

  signalPid(pid, "SIGTERM");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(POLL_INTERVAL_MS);
  }

  signalPid(pid, "SIGKILL");
  const killDeadline = Date.now() + 1_000;
  while (Date.now() < killDeadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(POLL_INTERVAL_MS);
  }
  return !isPidAlive(pid);
}

/**
 * A process's identity: its PID plus the `/proc` start time (field 22 of
 * `/proc/<pid>/stat`, in clock ticks). The start time distinguishes a live
 * process from a later, unrelated process that the kernel happened to assign
 * the same PID, so callers can refuse to signal a reused PID.
 */
export interface ProcessIdentity {
  pid: number;
  startTicks: number;
}

interface ProcStat {
  state: string;
  ppid: number;
  pgrp: number;
  /** Field 20: threads in the thread group, counting a zombie leader. */
  numThreads: number;
  startTicks: number;
}

/**
 * Parse the fields we care about out of a `/proc/<pid>/stat` line. The `comm`
 * field (field 2) is wrapped in parentheses and may itself contain spaces or
 * parentheses, so we anchor on the final `)` and index the numeric fields that
 * follow it.
 */
export function parseProcStat(content: string): ProcStat | undefined {
  const close = content.lastIndexOf(")");
  if (close === -1) return undefined;
  const fields = content.slice(close + 1).trim().split(/\s+/);
  // fields[0] is field 3 (state); field N maps to fields[N - 3].
  const state = fields[0];
  const ppid = Number(fields[4 - 3]);
  const pgrp = Number(fields[5 - 3]);
  const numThreads = Number(fields[20 - 3]);
  const startTicks = Number(fields[22 - 3]);
  if (state === undefined || ![ppid, pgrp, numThreads, startTicks].every(Number.isFinite)) {
    return undefined;
  }
  return { state, ppid, pgrp, numThreads, startTicks };
}

/**
 * A `/proc/<pid>/stat` read. Only ENOENT and ESRCH mean the process is gone.
 * Any other failure, such as EPERM or EACCES under `hidepid`, or an unparsable
 * line, is "unreadable": it proves nothing about whether the process exists.
 */
type ProcStatRead = ProcStat | "gone" | "unreadable";

function readProcStatEntry(pid: number): ProcStatRead {
  let content: string;
  try {
    content = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? "gone" : "unreadable";
  }
  return parseProcStat(content) ?? "unreadable";
}

function readProcStat(pid: number): ProcStat | undefined {
  // Unreadable is not proof of death: EPERM still has a live process.
  const read = readProcStatEntry(pid);
  return typeof read === "string" ? undefined : read;
}

/** Read a process's start time in clock ticks, or undefined if it is gone. */
export function readProcessStartTicks(pid: number): number | undefined {
  const stat = readProcStat(pid);
  return stat === undefined || stat.state === "Z" ? undefined : stat.startTicks;
}

/** Snapshot a live process's identity, or undefined if it is not running. */
export function readProcessIdentity(pid: number): ProcessIdentity | undefined {
  const startTicks = readProcessStartTicks(pid);
  return startTicks === undefined ? undefined : { pid, startTicks };
}

/**
 * Snapshot a process-group leader for cleanup, including a zombie leader whose
 * descendants may still be running in its group.
 */
export function readProcessGroupLeaderIdentity(
  pid: number,
): ProcessIdentity | undefined {
  const stat = readProcStat(pid);
  return stat === undefined || stat.pgrp !== pid
    ? undefined
    : { pid, startTicks: stat.startTicks };
}

/**
 * Confirm the PID still refers to the same process it did when the identity
 * was captured. Returns false if the process exited or the PID was reused.
 */
export function processIdentityMatches(identity: ProcessIdentity): boolean {
  const startTicks = readProcessStartTicks(identity.pid);
  return startTicks !== undefined && startTicks === identity.startTicks;
}

/**
 * Whether a recorded owner is still the same live process. A readable start-time
 * mismatch is PID reuse, and a readable zombie is dead even when its start time
 * still matches. If `/proc/<pid>/stat` cannot be read, fall back to
 * {@link isPidAlive}: only ESRCH is dead, EPERM stays alive.
 */
export function identityIsAlive(pid: number, startTicks?: number): boolean {
  if (startTicks === undefined) return isPidAlive(pid);
  const stat = readProcStat(pid);
  if (stat === undefined) return isPidAlive(pid);
  return stat.state !== "Z" && stat.startTicks === startTicks;
}

/**
 * Check whether any process in the given process group still exists, via a
 * `kill(2)` signal-0 probe. Unlike `listProcessGroupMembers`, this does not
 * read `/proc`, so it works on any POSIX platform (including Darwin) at the
 * cost of being a yes/no existence check rather than a member list. Useful to
 * confirm a group is empty when no `/proc`-backed `ProcessIdentity` for its
 * leader is available yet, such as during the brief window between spawning
 * an owned daemon and capturing its identity.
 */
export function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** List the PIDs of processes, zombies included, whose stat matches. */
function listProcesses(matches: (stat: ProcStat) => boolean): number[] {
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const stat = readProcStat(pid);
    if (stat !== undefined && matches(stat)) {
      pids.push(pid);
    }
  }
  return pids;
}

/** List the PIDs of live, non-zombie processes whose stat matches. */
function listLiveProcesses(matches: (stat: ProcStat) => boolean): number[] {
  return listProcesses((stat) => stat.state !== "Z" && matches(stat));
}

/** List the PIDs whose process group id equals `pgid`. */
export function listProcessGroupMembers(pgid: number): number[] {
  return listLiveProcesses((stat) => stat.pgrp === pgid);
}

/** List the live PIDs whose parent is `ppid`, wherever their group is. */
export function listChildProcesses(ppid: number): number[] {
  return listLiveProcesses((stat) => stat.ppid === ppid);
}

/**
 * `unverified` means a `/proc` read failed for a reason other than the process
 * being gone, such as EPERM, so the group may still exist. Like `reused` and
 * `survived`, it is not a success: callers must keep any state the group uses.
 */
export type StopProcessGroupOutcome =
  | "already-dead"
  | "reused"
  | "terminated"
  | "survived"
  | "unverified";

export interface StopProcessGroupResult {
  outcome: StopProcessGroupOutcome;
  signaled: boolean;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

function leaderGroupMismatch(leader: ProcStat, identity: ProcessIdentity): boolean {
  return leader.startTicks !== identity.startTicks || leader.pgrp !== identity.pid;
}

/**
 * Whether a process still runs code or holds resources, for group stop and
 * containment paths. A zombie thread-group leader can still have threads that run or
 * exit, because Linux shows the leader as Z once its own thread exits. Each
 * other thread leaves num_threads only after it releases its memory and files.
 * So a zombie with more than one thread still counts here.
 *
 * Identity checks such as `processIdentityMatches` keep treating every zombie
 * as dead, because their callers use that for ownership and PID-reuse rules.
 */
export function statCountsAsPresent(stat: {
  state: string | undefined;
  numThreads: number;
}): boolean {
  return stat.state !== "Z" || stat.numThreads > 1;
}

/**
 * Snapshot a process's identity with the group stop rule: a zombie with other
 * live threads still counts. Undefined if it is gone, a zombie with no other
 * thread, or its stat is unreadable.
 */
export function readPresentProcessIdentity(pid: number): ProcessIdentity | undefined {
  const stat = readProcStat(pid);
  return stat === undefined || !statCountsAsPresent(stat)
    ? undefined
    : { pid, startTicks: stat.startTicks };
}

/**
 * Confirm, immediately before a group stop signal, that the PID still has its
 * recorded start time and still counts as present, including a zombie with
 * other live threads. An unreadable stat never matches.
 */
export function presentProcessIdentityMatches(identity: ProcessIdentity): boolean {
  return readPresentProcessIdentity(identity.pid)?.startTicks === identity.startTicks;
}

export interface ProcessGroupPresence {
  /** Members that still count as present, including zombies with threads. */
  members: number[];
  /**
   * True when no readable member is present, but some `/proc` entry could not
   * be read and a signal-0 probe shows the group still exists. The unreadable
   * entry may be a member, so the group is not proven gone.
   */
  unverified: boolean;
}

/**
 * Scan `/proc` for the members of a process group with the group stop rule:
 * a zombie with other threads still counts as present, and an unreadable
 * entry never proves the group gone.
 */
export function readProcessGroupPresence(pgid: number): ProcessGroupPresence {
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return { members: [], unverified: isProcessGroupAlive(pgid) };
  }
  const members: number[] = [];
  let unreadable = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = readProcStatEntry(Number(entry));
    if (stat === "unreadable") {
      unreadable = true;
    } else if (stat !== "gone" && stat.pgrp === pgid && statCountsAsPresent(stat)) {
      members.push(Number(entry));
    }
  }
  return {
    members,
    unverified: members.length === 0 && unreadable && isProcessGroupAlive(pgid),
  };
}

type GroupState = "gone" | "present" | "unverified";

function groupMembersState(pgid: number): GroupState {
  const presence = readProcessGroupPresence(pgid);
  if (presence.members.length > 0) return "present";
  return presence.unverified ? "unverified" : "gone";
}

/** Whether the recorded leader or any group member may still remain. */
function processGroupState(identity: ProcessIdentity): GroupState {
  const leader = readProcStatEntry(identity.pid);
  if (leader === "unreadable") return "unverified";
  if (
    leader !== "gone" &&
    leader.startTicks === identity.startTicks &&
    statCountsAsPresent(leader)
  ) {
    return "present";
  }
  return groupMembersState(identity.pid);
}

const MISSING_LEADER_OUTCOMES: Record<GroupState, StopProcessGroupOutcome> = {
  gone: "already-dead",
  present: "reused",
  unverified: "unverified",
};

const AFTER_KILL_OUTCOMES: Record<GroupState, StopProcessGroupOutcome> = {
  gone: "terminated",
  present: "survived",
  unverified: "unverified",
};

async function waitForProcessGroupExit(
  identity: ProcessIdentity,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (processGroupState(identity) === "gone") {
      return true;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return false;
}

function classifyAfterTerm(identity: ProcessIdentity): StopProcessGroupResult | undefined {
  const members = groupMembersState(identity.pid);
  // Read the leader last, so the identity check is the final one before SIGKILL.
  const currentLeader = readProcStatEntry(identity.pid);
  if (currentLeader === "unreadable") {
    // The leader can no longer be checked for PID reuse, so do not escalate.
    return { outcome: "unverified", signaled: true };
  }
  if (currentLeader !== "gone" && leaderGroupMismatch(currentLeader, identity)) {
    return { outcome: "reused", signaled: true };
  }
  if (members === "gone" && (currentLeader === "gone" || !statCountsAsPresent(currentLeader))) {
    return { outcome: "terminated", signaled: true };
  }
  return undefined;
}

/**
 * Terminate a whole process group, identified by its group-leader identity,
 * with SIGTERM then SIGKILL escalation. Before the first signal, the recorded
 * process must still exist with its recorded start identity and lead the
 * recorded group. This remains verifiable while the leader is a zombie.
 * After that verified group receives SIGTERM, a missing leader does not make
 * its surviving same-pgid members unsafe: the pgid cannot be reused while they
 * remain, so SIGKILL escalation is valid. A reused live leader is still refused.
 * A zombie leader or member with other threads still counts as present, so
 * the group is not reported gone until those threads exit. An unreadable
 * leader stat is never treated as gone: before SIGTERM it refuses the stop,
 * and after it the stop does not escalate. Both return `unverified`.
 *
 * The leader must have been spawned as a process-group leader (e.g. `spawn`
 * with `detached: true`), so its PID doubles as the group id.
 */
export async function stopProcessGroupVerified(
  identity: ProcessIdentity,
  opts: { timeoutMs?: number } = {},
): Promise<StopProcessGroupResult> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const leader = readProcStatEntry(identity.pid);
  if (leader === "unreadable") {
    return { outcome: "unverified", signaled: false };
  }
  if (leader === "gone") {
    return {
      outcome: MISSING_LEADER_OUTCOMES[groupMembersState(identity.pid)],
      signaled: false,
    };
  }
  if (leaderGroupMismatch(leader, identity)) {
    return { outcome: "reused", signaled: false };
  }

  signalGroup(identity.pid, "SIGTERM");
  if (await waitForProcessGroupExit(identity, timeoutMs)) {
    return { outcome: "terminated", signaled: true };
  }

  const afterTerm = classifyAfterTerm(identity);
  if (afterTerm !== undefined) {
    return afterTerm;
  }
  signalGroup(identity.pid, "SIGKILL");
  if (await waitForProcessGroupExit(identity, 1_000)) {
    return { outcome: "terminated", signaled: true };
  }
  return { outcome: AFTER_KILL_OUTCOMES[processGroupState(identity)], signaled: true };
}
