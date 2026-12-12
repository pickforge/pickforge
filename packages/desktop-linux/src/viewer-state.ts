import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  DirHandle,
  getSession,
  sessionDataDir,
  identityIsAlive,
  presentProcessIdentityMatches,
  processIdentityMatches,
  readPresentProcessIdentity,
  readProcessIdentity,
  readProcessGroupLeaderIdentity,
  readProcessGroupPresence,
  stopProcessGroupVerified,
} from "@pickforge/lab-core";
import type { DesktopSessionInfo, EnvLike } from "@pickforge/lab-core";
import { withSessionVncLock } from "./session.js";
import { sleep } from "./util.js";

/**
 * Private per-session state of the passive browser viewer
 * (pickforge/pickforge#207): the viewer directory, the bridge capability
 * token, one record per viewer launch, the only way the bridge reaches the
 * session's VNC server, and teardown. The directory is
 * `<session data dir>/viewer/` (0700); files in it are 0600.
 *
 */
/** 32 lowercase hex characters (16 random bytes). */
export const VIEWER_LAUNCH_ID_PATTERN = /^[0-9a-f]{32}$/;

export type ViewerBrowserKind = "chromium" | "firefox";

export interface ViewerWindowSize {
  width: number;
  height: number;
}

export interface ViewerHyprlandLaunch {
  /** Absolute path of the hyprctl binary the launcher used. */
  hyprctl: string;
  /** `HYPRLAND_INSTANCE_SIGNATURE` of the compositor that owns the window. */
  instance: string;
  /** `XDG_RUNTIME_DIR` that holds that instance's socket. */
  xdgRuntimeDir: string;
  /** Set for a hyprlang config; absent for the Lua config provider. */
  provider?: "hyprlang";
  /** Optional explicit transport override (`"subprocess"` forces `hyprctl` even when a live socket exists). */
  transport?: "ipc" | "subprocess";
  /** Name of the runtime window rule, disabled once the window has mapped. */
  ruleName: string;
  /** Anchored regex that matches only this launch's window class. */
  classPattern: string;
}

export interface BrowserViewerLaunchRecord {
  kind?: "browser";
  launchId: string;
  sessionId: string;
  createdAt: string;
  browser: {
    kind: ViewerBrowserKind;
    binary: string;
  };
  /** `<viewer dir>/launches/<launchId>/profile`, a fresh private browser profile. */
  profileDir: string;
  /** Browser main process, recorded right after spawn. */
  pid?: number;
  startTicks?: number;
  thumbnail: ViewerWindowSize;
  expanded: ViewerWindowSize;
  /** Present only when the Hyprland adapter placed the window. */
  hyprland?: ViewerHyprlandLaunch;
}

export interface NativeViewerLaunchRecord {
  kind: "native";
  launchId: string;
  sessionId: string;
  createdAt: string;
  binary: string;
  hostPid: number;
  hostStartTicks: number;
  viewerPid: number;
  viewerStartTicks: number;
  /** Alias used by the compositor adapter. */
  pid: number;
  startTicks: number;
  thumbnail: ViewerWindowSize;
  expanded: ViewerWindowSize;
  hyprland?: ViewerHyprlandLaunch;
}

export type ViewerLaunchRecord = BrowserViewerLaunchRecord | NativeViewerLaunchRecord;

export interface PreparedViewerLaunch {
  launchId: string;
  launchDir: string;
  profileDir: string;
}

export type ViewerVncUnavailableReason =
  | "unavailable"
  | "writable"
  | "session-ended";

/** Why the bridge could not reach a read-only VNC server for the session. */
export class ViewerVncUnavailableError extends Error {
  readonly reason: ViewerVncUnavailableReason;

  constructor(reason: ViewerVncUnavailableReason, message: string) {
    super(message);
    this.name = "ViewerVncUnavailableError";
    this.reason = reason;
  }
}

function assertSessionId(sessionId: string): void {
  if (!/^(desk|andr|duo|brow)-[0-9a-f]{6,}$/.test(sessionId)) {
    throw new Error("Invalid session id");
  }
}

/** Return the private viewer directory for a valid session id. */
export function sessionViewerDir(
  sessionId: string,
  registryEnv: EnvLike = process.env,
): string {
  assertSessionId(sessionId);
  return path.join(sessionDataDir(sessionId, registryEnv), "viewer");
}

function assertPrivate(stats: fs.Stats, directory: boolean): void {
  if (
    stats.uid !== process.getuid?.() ||
    (stats.mode & 0o777) !== (directory ? 0o700 : 0o600) ||
    (directory ? !stats.isDirectory() : !stats.isFile())
  ) {
    throw new Error("Unsafe viewer state ownership or permissions");
  }
}

async function privateChild(
  parent: DirHandle,
  name: string,
  create: boolean,
): Promise<DirHandle> {
  const directoryHandle = await (create
    ? parent.ensureChildDir(name, 0o700)
    : parent.openChild(name));
  try {
    assertPrivate(directoryHandle.stat, true);
    return directoryHandle;
  } catch (error) {
    await directoryHandle.close();
    throw error;
  }
}

/** Bind all state access to verified directory descriptors. */
export async function withViewerDir<T>(
  sessionId: string,
  registryEnv: EnvLike,
  create: boolean,
  operation: (directoryHandle: DirHandle) => Promise<T>,
): Promise<T> {
  const viewer = sessionViewerDir(sessionId, registryEnv);
  const registryRoot = await DirHandle.open(
    path.dirname(path.dirname(viewer)),
    {
      followFinal: true,
    },
  );
  let sessionDirectory: DirHandle | undefined;
  let directoryHandle: DirHandle | undefined;
  try {
    if (registryRoot.stat.uid !== process.getuid?.()) {
      throw new Error("Wrong session directory owner");
    }
    sessionDirectory = await (create
      ? registryRoot.ensureChildDir(sessionId, 0o700)
      : registryRoot.openChild(sessionId));
    if (sessionDirectory.stat.uid !== process.getuid?.()) {
      throw new Error("Wrong session data owner");
    }
    directoryHandle = await privateChild(sessionDirectory, "viewer", create);
    return await operation(directoryHandle);
  } finally {
    await directoryHandle?.close();
    await sessionDirectory?.close();
    await registryRoot.close();
  }
}

/**
 * Read `viewer/host.json` using descriptor-bound checks, returning `undefined`
 * when the session's `viewer/` directory or `host.json` is verified absent.
 * Throws on symlinks, bad ownership/permissions, FIFOs, or unreadable entries (#371).
 */
export async function readViewerHostFileIfPresent(
  sessionId: string,
  registryEnv: EnvLike,
): Promise<string | undefined> {
  const viewer = sessionViewerDir(sessionId, registryEnv);
  const registryRoot = await DirHandle.open(path.dirname(path.dirname(viewer)), {
    followFinal: true,
  });
  let sessionDirectory: DirHandle | undefined;
  let viewerDirectory: DirHandle | undefined;
  try {
    if (registryRoot.stat.uid !== process.getuid?.()) {
      throw new Error("Wrong session directory owner");
    }
    sessionDirectory = await registryRoot.openChild(sessionId);
    if (sessionDirectory.stat.uid !== process.getuid?.()) {
      throw new Error("Wrong session data owner");
    }
    if ((await sessionDirectory.lstatChild("viewer")) === undefined) {
      return undefined;
    }
    viewerDirectory = await privateChild(sessionDirectory, "viewer", false);
    return await readViewerPrivateFile(viewerDirectory, "host.json");
  } finally {
    await viewerDirectory?.close();
    await sessionDirectory?.close();
    await registryRoot.close();
  }
}

/** Reject special files before open; O_NOFOLLOW also closes the symlink race. */
export async function readViewerPrivateFile(
  directoryHandle: DirHandle,
  name: string,
): Promise<string | undefined> {
  const stats = await directoryHandle.lstatChild(name);
  if (stats === undefined) {
    return undefined;
  }
  assertPrivate(stats, false);
  const file = await directoryHandle.openFile(
    name,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const fileStat = await file.stat();
    assertPrivate(fileStat, false);
    if (fileStat.size > 64 * 1024) {
      throw new Error("Viewer state file is too large");
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

/** Write a private state file atomically through its verified directory. */
export async function writeViewerPrivateFile(
  directoryHandle: DirHandle,
  name: string,
  content: string,
): Promise<void> {
  const existing = await directoryHandle.lstatChild(name);
  if (existing !== undefined) {
    assertPrivate(existing, false);
  }
  const temporaryName = `.tmp-${randomBytes(16).toString("hex")}`;
  const file = await directoryHandle.openFile(
    temporaryName,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.chmod(0o600);
    await file.writeFile(content, "utf8");
    await file.sync();
    const target = await directoryHandle.lstatChild(name);
    if (target !== undefined) {
      assertPrivate(target, false);
    }
    await fs.promises.rename(
      directoryHandle.resolve(temporaryName),
      directoryHandle.resolve(name),
    );
  } finally {
    await file.close();
    await directoryHandle.unlinkChild(temporaryName);
  }
}

function validSize(value: unknown): value is ViewerWindowSize {
  const size = value as ViewerWindowSize | undefined;
  if (size === null || size === undefined) {
    return false;
  }
  return positive(size.width) && positive(size.height);
}

function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function absolutePath(value: unknown): value is string {
  return typeof value === "string" && path.isAbsolute(value);
}

function validHyprlandInstance(value: unknown): boolean {
  return typeof value === "string" && /^[A-Za-z0-9_]+$/.test(value);
}

function validClassPattern(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    !/[\x00-\x1f\x7f-\x9f]/.test(value)
  );
}

function validHyprland(
  hyprland: ViewerHyprlandLaunch | undefined,
  launchId: string,
): boolean {
  if (hyprland === undefined) {
    return true;
  }
  if (hyprland === null || !absolutePath(hyprland.hyprctl)) {
    return false;
  }
  if (!validHyprlandInstance(hyprland.instance)) {
    return false;
  }
  if (!absolutePath(hyprland.xdgRuntimeDir)) {
    return false;
  }
  if (hyprland.provider !== undefined && hyprland.provider !== "hyprlang") {
    return false;
  }
  if (
    hyprland.transport !== undefined &&
    hyprland.transport !== "ipc" &&
    hyprland.transport !== "subprocess"
  ) {
    return false;
  }
  if (hyprland.ruleName !== `pickforge-viewer-${launchId}`) {
    return false;
  }
  return validClassPattern(hyprland.classPattern);
}

function validBrowserIdentity(launchRecord: BrowserViewerLaunchRecord): boolean {
  if (launchRecord.pid !== undefined && !positive(launchRecord.pid)) {
    return false;
  }
  if (launchRecord.startTicks === undefined) {
    return true;
  }
  return positive(launchRecord.startTicks) && launchRecord.pid !== undefined;
}

function validBrowser(
  launchRecord: BrowserViewerLaunchRecord,
  sessionId: string,
  launchId: string,
  registryEnv: EnvLike,
): boolean {
  const browser = launchRecord.browser;
  if (browser?.kind !== "chromium" && browser?.kind !== "firefox") {
    return false;
  }
  if (!absolutePath(browser.binary)) {
    return false;
  }
  const expectedProfile = path.join(
    sessionViewerDir(sessionId, registryEnv),
    "launches",
    launchId,
    "profile",
  );
  if (launchRecord.profileDir !== expectedProfile) {
    return false;
  }
  return validBrowserIdentity(launchRecord);
}

function validCreatedAt(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validLaunchProcess(record: ViewerLaunchRecord, sessionId: string, launchId: string, env: EnvLike): boolean {
  if (record.kind !== "native") {
    return (record.kind === undefined || record.kind === "browser") && validBrowser(record, sessionId, launchId, env);
  }
  return absolutePath(record.binary) &&
    [record.hostPid, record.hostStartTicks, record.viewerPid, record.viewerStartTicks].every(positive) &&
    record.pid === record.viewerPid && record.startTicks === record.viewerStartTicks;
}

function validRecord(
  value: unknown,
  sessionId: string,
  launchId: string,
  registryEnv: EnvLike,
): value is ViewerLaunchRecord {
  const launchRecord = value as ViewerLaunchRecord | undefined;
  if (
    launchRecord === null ||
    launchRecord === undefined ||
    typeof launchRecord !== "object"
  ) {
    return false;
  }
  if (
    !VIEWER_LAUNCH_ID_PATTERN.test(launchId) ||
    launchRecord.launchId !== launchId ||
    launchRecord.sessionId !== sessionId
  ) {
    return false;
  }
  if (!validCreatedAt(launchRecord.createdAt)) {
    return false;
  }
  if (!validLaunchProcess(launchRecord, sessionId, launchId, registryEnv)) return false;
  if (!validSize(launchRecord.thumbnail) || !validSize(launchRecord.expanded)) {
    return false;
  }
  return validHyprland(launchRecord.hyprland, launchId);
}

async function withLaunch<T>(
  directoryHandle: DirHandle,
  launchId: string,
  operation: (launch: DirHandle) => Promise<T>,
): Promise<T> {
  if (!VIEWER_LAUNCH_ID_PATTERN.test(launchId)) {
    throw new Error("Invalid viewer launch id");
  }
  const launches = await privateChild(directoryHandle, "launches", false);
  let launch: DirHandle | undefined;
  try {
    launch = await privateChild(launches, launchId, false);
    return await operation(launch);
  } finally {
    await launch?.close();
    await launches.close();
  }
}

async function readRecord(
  directoryHandle: DirHandle,
  sessionId: string,
  launchId: string,
  registryEnv: EnvLike,
): Promise<ViewerLaunchRecord | undefined> {
  return withLaunch(directoryHandle, launchId, async (launch) => {
    const profile = await privateChild(launch, "profile", false);
    await profile.close();
    const recordJson = await readViewerPrivateFile(launch, "launch.json");
    if (recordJson === undefined) {
      return undefined;
    }
    const record: unknown = JSON.parse(recordJson);
    return validRecord(record, sessionId, launchId, registryEnv)
      ? record
      : undefined;
  });
}

/** Read a validated launch record, or return undefined for unsafe or absent state. */
export async function readViewerLaunchRecord(
  sessionId: string,
  launchId: string,
  registryEnv: EnvLike = process.env,
): Promise<ViewerLaunchRecord | undefined> {
  try {
    return await withViewerDir(
      sessionId,
      registryEnv,
      false,
      (directoryHandle) =>
        readRecord(directoryHandle, sessionId, launchId, registryEnv),
    );
  } catch {
    return undefined;
  }
}

async function isLiveBrowserLaunch(
  directoryHandle: DirHandle,
  sessionId: string,
  launchId: string,
  registryEnv: EnvLike,
): Promise<boolean> {
  if (!VIEWER_LAUNCH_ID_PATTERN.test(launchId)) {
    return false;
  }
  const record = await readRecord(
    directoryHandle,
    sessionId,
    launchId,
    registryEnv,
  ).catch(() => undefined);
  return (
    record !== undefined &&
    record.kind !== "native" &&
    record.pid !== undefined &&
    identityIsAlive(record.pid, record.startTicks)
  );
}

/** True while any recorded browser viewer launch for the session still has a live process. */
export async function hasLiveBrowserViewerLaunch(
  sessionId: string,
  registryEnv: EnvLike = process.env,
): Promise<boolean> {
  try {
    return await withViewerDir(
      sessionId,
      registryEnv,
      false,
      async (directoryHandle) => {
        let launches: DirHandle;
        try {
          launches = await privateChild(directoryHandle, "launches", false);
        } catch {
          return false;
        }
        try {
          for (const name of await launches.readEntryNames()) {
            if (
              await isLiveBrowserLaunch(
                directoryHandle,
                sessionId,
                name,
                registryEnv,
              )
            ) {
              return true;
            }
          }
          return false;
        } finally {
          await launches.close();
        }
      },
    );
  } catch {
    return false;
  }
}

/** Validate and atomically write a launch record with mode 0600. */
export async function writeViewerLaunchRecord(
  record: ViewerLaunchRecord,
  registryEnv: EnvLike = process.env,
): Promise<void> {
  if (!validRecord(record, record.sessionId, record.launchId, registryEnv)) {
    throw new Error("Invalid viewer launch record");
  }
  await withViewerDir(record.sessionId, registryEnv, false, (directoryHandle) =>
    withLaunch(directoryHandle, record.launchId, async (launch) => {
      const profile = await privateChild(launch, "profile", false);
      await profile.close();
      await writeViewerPrivateFile(
        launch,
        "launch.json",
        `${JSON.stringify(record)}\n`,
      );
    }),
  );
}

/**
 * The identity `host.json` records for `host.sock`. ext4 gives a freed inode
 * number to the next file, so a replaced socket can keep `ino` and `dev`
 * (#404). Its ctime is the time it was created or changed, so it differs.
 */
export interface ViewerSocketIdentity {
  socketIno: number;
  socketDev: number;
  socketCtimeNs: string;
}

export function viewerSocketIdentity(stats: fs.BigIntStats): ViewerSocketIdentity {
  return { socketIno: Number(stats.ino), socketDev: Number(stats.dev), socketCtimeNs: stats.ctimeNs.toString() };
}

export async function lstatViewerSocket(file: string): Promise<fs.BigIntStats | undefined> {
  try {
    return await fs.promises.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Open the private viewer directory that holds a recorded socket. Clients
 * check and connect through its descriptor, so the socket path stays short
 * whatever the length of the session home (#413).
 */
export async function openViewerSocketDir(socket: string): Promise<DirHandle> {
  const directoryHandle = await DirHandle.open(path.dirname(socket));
  try {
    assertPrivate(directoryHandle.stat, true);
    return directoryHandle;
  } catch (error) {
    await directoryHandle.close();
    throw error;
  }
}

/** True when this user's socket has the identity that readiness recorded. */
export function sameViewerSocket(stats: fs.BigIntStats, host: Record<string, unknown>): boolean {
  if (!stats.isSocket() || Number(stats.uid) !== process.getuid?.()) return false;
  return Object.entries(viewerSocketIdentity(stats)).every(([key, value]) => host[key] === value);
}

/** Remove readiness whose host and viewer are both gone, refusing a replaced socket. */
export async function removeDeadViewerReadiness(directory: DirHandle, host: Record<string, unknown>): Promise<void> {
  const socket = await lstatViewerSocket(directory.resolve("host.sock"));
  if (socket !== undefined) {
    // Readiness from a host before #404 has no ctime, so it cannot prove the
    // socket is its own. Keep the socket; the next start replaces it.
    if (host.socketCtimeNs === undefined) {
      await directory.unlinkChild("host.json");
      return;
    }
    if (!sameViewerSocket(socket, host)) throw new Error("Unsafe stale viewer socket");
  }
  await directory.unlinkChild("host.sock");
  await directory.unlinkChild("host.json");
}

async function removeNativeReadiness(directory: DirHandle, record: NativeViewerLaunchRecord): Promise<void> {
  const json = await readViewerPrivateFile(directory, "host.json");
  if (json === undefined) return;
  const host = JSON.parse(json) as Record<string, unknown>;
  const expected = { sessionId: record.sessionId, launchId: record.launchId, pid: record.hostPid, startTicks: record.hostStartTicks,
    viewerPid: record.viewerPid, viewerStartTicks: record.viewerStartTicks };
  if (!Object.entries(expected).every(([key, value]) => host[key] === value)) return;
  await removeDeadViewerReadiness(directory, host);
}

async function removeLaunchIn(
  directoryHandle: DirHandle,
  sessionId: string,
  launchId: string,
  registryEnv: EnvLike,
): Promise<void> {
  await withLaunch(directoryHandle, launchId, async (launch) => {
    const recordJson = await readViewerPrivateFile(launch, "launch.json");
    if (recordJson !== undefined) {
      const launchRecord: unknown = JSON.parse(recordJson);
      if (!validRecord(launchRecord, sessionId, launchId, registryEnv)) {
        throw new Error("Invalid viewer record prevents removal");
      }
      if (launchRecord.kind === "native") {
        if (nativeProcessesPresent(launchRecord)) throw new ViewerProcessesAliveError([launchRecord.hostPid, launchRecord.viewerPid], launchId);
        await removeNativeReadiness(directoryHandle, launchRecord);
        return;
      }
      if (remainingViewerProcesses(launchRecord).length !== 0) {
        await waitForViewerGroupExit(launchRecord);
        const remaining = remainingViewerProcesses(launchRecord);
        if (remaining.length !== 0) {
          throw new ViewerProcessesAliveError(remaining, launchId);
        }
      }
    }
  });
  const launches = await privateChild(directoryHandle, "launches", false);
  try {
    await fs.promises.rm(launches.resolve(launchId), { recursive: true });
  } finally {
    await launches.close();
  }
}

/** Remove a launch only after its recorded browser is confirmed gone. */
export async function removeViewerLaunch(
  sessionId: string,
  launchId: string,
  registryEnv: EnvLike = process.env,
): Promise<void> {
  await withViewerDir(sessionId, registryEnv, false, (directoryHandle) =>
    removeLaunchIn(directoryHandle, sessionId, launchId, registryEnv),
  );
}

async function pruneLaunchEntry(
  directoryHandle: DirHandle,
  launches: DirHandle,
  sessionId: string,
  name: string,
  registryEnv: EnvLike,
): Promise<void> {
  const stats = await launches.lstatChild(name);
  const record = await readViewerLaunchRecord(sessionId, name, registryEnv);
  if (record?.kind === "native") {
    if (!nativeProcessesPresent(record)) await removeLaunchIn(directoryHandle, sessionId, name, registryEnv);
    return;
  }
  const gone =
    record?.pid !== undefined &&
    !identityIsAlive(record.pid, record.startTicks);
  const old =
    record?.pid === undefined &&
    Date.now() -
      (record === undefined
        ? (stats?.mtimeMs ?? Date.now())
        : Date.parse(record.createdAt)) >
      600_000;
  if (gone || old) {
    await removeLaunchIn(directoryHandle, sessionId, name, registryEnv);
  }
}

async function pruneLaunches(
  directoryHandle: DirHandle,
  sessionId: string,
  registryEnv: EnvLike,
): Promise<void> {
  const launches = await privateChild(directoryHandle, "launches", true);
  try {
    for (const name of await launches.readEntryNames()) {
      if (!VIEWER_LAUNCH_ID_PATTERN.test(name)) {
        continue;
      }
      try {
        await pruneLaunchEntry(
          directoryHandle,
          launches,
          sessionId,
          name,
          registryEnv,
        );
      } catch {
        // Keep unsafe entries for teardown to report; they must not block a new launch.
      }
    }
  } finally {
    await launches.close();
  }
}

/** Create a private browser profile and prune confirmed dead or stale launches. */
export async function prepareViewerLaunch(
  sessionId: string,
  registryEnv: EnvLike = process.env,
): Promise<PreparedViewerLaunch> {
  return withViewerDir(
    sessionId,
    registryEnv,
    true,
    async (directoryHandle) => {
      await pruneLaunches(directoryHandle, sessionId, registryEnv);
      const launches = await privateChild(directoryHandle, "launches", true);
      const launchId = randomBytes(16).toString("hex");
      let launch: DirHandle | undefined;
      let profile: DirHandle | undefined;
      try {
        await launches.mkdirChild(launchId, 0o700);
        launch = await privateChild(launches, launchId, false);
        profile = await privateChild(launch, "profile", true);
        const launchDir = path.join(
          sessionViewerDir(sessionId, registryEnv),
          "launches",
          launchId,
        );
        return {
          launchId,
          launchDir,
          profileDir: path.join(launchDir, "profile"),
        };
      } finally {
        await profile?.close();
        await launch?.close();
        await launches.close();
      }
    },
  );
}

function validVncDesktop(
  desktop: DesktopSessionInfo | undefined,
): desktop is DesktopSessionInfo & {
  vncPid: number;
  vncStartTimeTicks: number;
  vncPort: number;
} {
  if (desktop === undefined) {
    return false;
  }
  if (!positive(desktop.vncPid) || !positive(desktop.vncStartTimeTicks)) {
    return false;
  }
  if (!positive(desktop.vncPort) || desktop.vncPort > 65_535) {
    return false;
  }
  return processIdentityMatches({
    pid: desktop.vncPid,
    startTicks: desktop.vncStartTimeTicks,
  });
}

/** Verify and connect to read-only VNC while holding the session's VNC lock. */
export async function connectSessionVncReadOnly(
  sessionId: string,
  registryEnv: EnvLike = process.env,
): Promise<net.Socket> {
  assertSessionId(sessionId);
  return withSessionVncLock(sessionId, registryEnv, async () => {
    const record = await getSession(sessionId, registryEnv);
    if (record?.status !== "running") {
      throw new ViewerVncUnavailableError("session-ended", "Session ended");
    }
    const desktop = record.desktop;
    if (!validVncDesktop(desktop)) {
      throw new ViewerVncUnavailableError(
        "unavailable",
        "Read-only VNC unavailable",
      );
    }
    if (desktop.vncViewOnly !== true) {
      throw new ViewerVncUnavailableError("writable", "VNC is writable");
    }
    const port = desktop.vncPort;
    return new Promise<net.Socket>((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port });
      const timer = setTimeout(() => fail(), 2_000);
      const fail = (): void => {
        clearTimeout(timer);
        socket.destroy();
        reject(
          new ViewerVncUnavailableError("unavailable", "VNC connection failed"),
        );
      };
      socket.once("error", fail);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.off("error", fail);
        resolve(socket);
      });
    });
  });
}

interface ViewerProcessOwner {
  pid?: number;
  startTicks?: number;
  profileDir?: string;
}

class ViewerProcessesAliveError extends Error {
  constructor(pids: number[], launchId?: string) {
    const launch =
      launchId === undefined ? "" : ` for launch ${JSON.stringify(launchId)}`;
    super(`Viewer processes are still alive${launch}: pids ${pids.join(", ")}`);
    this.name = "ViewerProcessesAliveError";
  }
}

function remainingViewerProcesses(owner: ViewerProcessOwner): number[] {
  if (owner.pid === undefined) {
    return [];
  }
  const current = readProcessIdentity(owner.pid);
  if (current !== undefined && owner.startTicks !== undefined) {
    if (current.startTicks !== owner.startTicks) {
      // Linux cannot reuse a pid while the old group still has members.
      return [];
    }
  }
  // Count zombies whose other threads still run, as the verified group stop
  // does. An unreadable entry or an unreadable leader keeps the group present.
  const group = readProcessGroupPresence(owner.pid);
  const members = group.members;
  if (
    (group.unverified || identityIsAlive(owner.pid)) &&
    !members.includes(owner.pid)
  ) {
    members.push(owner.pid);
  }
  return members;
}

async function waitForViewerGroupExit(
  owner: ViewerProcessOwner,
): Promise<boolean> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (remainingViewerProcesses(owner).length === 0) {
      return true;
    }
    await sleep(25);
  }
  return remainingViewerProcesses(owner).length === 0;
}

function processHasViewerProfile(
  pid: number,
  profileDir: string | undefined,
): boolean {
  if (profileDir === undefined) {
    return false;
  }
  return readProcessArguments(pid).some(
    (argument) =>
      argument === profileDir || argument === `--user-data-dir=${profileDir}`,
  );
}

/**
 * Read a process's arguments. A zombie leader with live threads shows an
 * empty cmdline, so read it through one of its other threads instead.
 */
function readProcessArguments(pid: number): string[] {
  const own = readCmdline(`/proc/${pid}/cmdline`);
  if (own !== "") {
    return own.split("\0");
  }
  let tids: string[];
  try {
    tids = fs.readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  for (const tid of tids) {
    if (tid === String(pid)) continue;
    const content = readCmdline(`/proc/${pid}/task/${tid}/cmdline`);
    if (content !== "") return content.split("\0");
  }
  return [];
}

function readCmdline(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function signalViewerPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

function signalOwnedViewerProcesses(
  owner: ViewerProcessOwner,
  signal: NodeJS.Signals,
): boolean {
  if (owner.pid === undefined) {
    return false;
  }
  // A zombie leader or member with other live threads still counts, as in the
  // verified group stop. The identity recheck stays the last read before a signal.
  const leader = readProcessGroupLeaderIdentity(owner.pid);
  if (leader !== undefined && leader.startTicks === owner.startTicks) {
    if (presentProcessIdentityMatches(leader)) {
      signalViewerPid(-leader.pid, signal);
      return true;
    }
  }
  let signaled = false;
  for (const pid of remainingViewerProcesses(owner)) {
    const identity = readPresentProcessIdentity(pid);
    if (identity === undefined) {
      continue;
    }
    const recorded =
      pid === owner.pid && identity.startTicks === owner.startTicks;
    if (!recorded && !processHasViewerProfile(pid, owner.profileDir)) {
      continue;
    }
    // Recheck the captured identity after reading cmdline and before every signal.
    if (presentProcessIdentityMatches(identity)) {
      signalViewerPid(pid, signal);
      signaled = true;
    }
  }
  return signaled;
}

async function stopViewerProcess(owner: ViewerProcessOwner): Promise<void> {
  if (remainingViewerProcesses(owner).length === 0) {
    return;
  }
  signalOwnedViewerProcesses(owner, "SIGTERM");
  if (await waitForViewerGroupExit(owner)) {
    return;
  }
  if (signalOwnedViewerProcesses(owner, "SIGKILL")) {
    if (await waitForViewerGroupExit(owner)) {
      return;
    }
  }
  const remaining = remainingViewerProcesses(owner);
  if (remaining.length !== 0) {
    throw new ViewerProcessesAliveError(remaining);
  }
}

function nativeProcessesPresent(record: NativeViewerLaunchRecord): boolean {
  return processIdentityMatches({ pid: record.hostPid, startTicks: record.hostStartTicks }) ||
    processIdentityMatches({ pid: record.viewerPid, startTicks: record.viewerStartTicks });
}

/** Stop the detached host group, then its child if the leader already exited. */
export async function stopNativeViewerProcesses(record: NativeViewerLaunchRecord): Promise<void> {
  await stopProcessGroupVerified({ pid: record.hostPid, startTicks: record.hostStartTicks }, { timeoutMs: 1_000 });
  const viewer = { pid: record.viewerPid, startTicks: record.viewerStartTicks };
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!processIdentityMatches(viewer)) break;
    signalViewerPid(viewer.pid, signal);
    const deadline = Date.now() + 1_000;
    while (processIdentityMatches(viewer) && Date.now() < deadline) await sleep(25);
  }
  if (processIdentityMatches(viewer) || processIdentityMatches({ pid: record.hostPid, startTicks: record.hostStartTicks })) {
    throw new ViewerProcessesAliveError([record.hostPid, record.viewerPid], record.launchId);
  }
}

/** Stop verified viewer processes and remove state only when cleanup succeeds. */
export async function stopSessionViewer(
  sessionId: string,
  desktop: DesktopSessionInfo | undefined,
  registryEnv: EnvLike = process.env,
): Promise<Error[]> {
  const failures: Error[] = [];
  const capture = async (
    operation: () => Promise<void>,
    message = "Viewer cleanup failed",
  ): Promise<void> => {
    try {
      await operation();
    } catch (error) {
      const detail =
        error instanceof ViewerProcessesAliveError ? `: ${error.message}` : "";
      failures.push(new Error(`${message}${detail}`));
    }
  };
  await capture(
    () =>
      stopViewerProcess({
        pid: desktop?.viewerBridgePid,
        startTicks: desktop?.viewerBridgeStartTimeTicks,
      }),
    "Viewer bridge cleanup failed",
  );
  if (!fs.existsSync(sessionViewerDir(sessionId, registryEnv))) {
    // lstat also detects a dangling symlink, which must not be treated as absent.
    try {
      await fs.promises.lstat(sessionViewerDir(sessionId, registryEnv));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return failures;
      }
    }
  }
  await capture(() =>
    withViewerDir(sessionId, registryEnv, false, async (directoryHandle) => {
      if ((await directoryHandle.lstatChild("launches")) === undefined) {
        return;
      }
      const launches = await privateChild(directoryHandle, "launches", false);
      try {
        for (const name of await launches.readEntryNames()) {
          await capture(
            async () => {
              if (!VIEWER_LAUNCH_ID_PATTERN.test(name)) {
                throw new Error("Unknown viewer state");
              }
              const record = await readRecord(
                directoryHandle,
                sessionId,
                name,
                registryEnv,
              );
              if (record === undefined) {
                await withLaunch(directoryHandle, name, async (launch) => {
                  if ((await launch.lstatChild("launch.json")) !== undefined) {
                    throw new Error("Invalid viewer record");
                  }
                });
              } else {
                if (record.kind === "native") await stopNativeViewerProcesses(record);
                else await stopViewerProcess(record);
              }
            },
            `Viewer cleanup failed for launch ${JSON.stringify(name)}`,
          );
        }
      } finally {
        await launches.close();
      }
    }),
  );
  if (failures.length === 0) {
    await capture(async () => {
      const sessionDirectory = await DirHandle.open(
        sessionDataDir(sessionId, registryEnv),
      );
      try {
        const viewer = await privateChild(sessionDirectory, "viewer", false);
        await viewer.close();
        await fs.promises.rm(sessionDirectory.resolve("viewer"), {
          recursive: true,
        });
      } finally {
        await sessionDirectory.close();
      }
    });
  }
  return failures;
}
