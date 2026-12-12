import {
  holdHumanLease,
  defaultSpawnWatchdog,
  type SpawnWatchdogFn,
  type TakeoverWatchdogHandle,
} from "./takeover-hold.js";
export type { SpawnWatchdogFn, TakeoverWatchdogHandle } from "./takeover-hold.js";
import { randomBytes } from "node:crypto";
import { enterPlainBrowser, restoreCdpBrowser } from "@pickforge/lab-browser";
import { getSession, HumanLeaseHeldError, resolveDesktopCapableSession, type DesktopSessionInfo } from "@pickforge/lab-core";
import {
  startNativeViewerHost,
  findNativeViewerHost,
  stopNativeViewerHost,
  detectVncViewer,
  endHumanTakeover,
  ensureSessionVnc,
  missingVncViewerGuidance,
  openVncViewer,
  startHumanTakeover,
  type EndHumanTakeoverOptions,
  type EndHumanTakeoverResult,
  type HumanTakeoverHandle,
  type NativeViewerHostIdentity,
  type TakeoverEndReason,
  type TakeoverVncState,
  withSessionVncLock,
} from "@pickforge/lab-desktop-linux";
import { ensureViewerBridge, type EnsuredViewerBridge } from "../viewer/bridge-daemon.js";
import { detectNativeViewer, nativeViewerVersion } from "../viewer/native.js";
import { setTimeout as sleep } from "node:timers/promises";
import { processIdentityMatches } from "@pickforge/lab-core";
import { buildViewerUrl, viewerLabel } from "../viewer/contract.js";
import {
  detectViewerBrowser,
  hasGraphicalSession,
  launchViewerWindow,
  type LaunchedViewerWindow,
} from "../viewer/launch.js";
import {
  resolveProjectDir,
  runReported,
  type BaseCliOptions,
  type CommandResult,
} from "./shared.js";

export interface WatchOptions extends BaseCliOptions {
  session?: string;
  waitForViewerExit?: boolean;
  control?: boolean;
  /** @internal test hook: override how the crash-recovery watchdog is spawned. */
  _spawnWatchdog?: SpawnWatchdogFn;
}

const TAKEOVER_SIGNALS = ["SIGINT", "SIGTERM"] as const;

function controlViewerFailureDetail(
  viewer: Awaited<ReturnType<typeof openVncViewer>>,
  reason: TakeoverEndReason,
  viewerError?: string,
): string | undefined {
  if (viewerError !== undefined) return viewerError;
  if (!viewer.opened) return viewer.guidance ?? "VNC viewer could not be opened.";
  if (reason !== "return") return undefined;
  if (typeof viewer.exitCode === "number" && viewer.exitCode !== 0) {
    return `${viewer.viewer ?? "VNC viewer"} exited with code ${viewer.exitCode}`;
  }
  if ((viewer.exitCode === null || viewer.exitCode === undefined) && viewer.signal != null) {
    return `${viewer.viewer ?? "VNC viewer"} terminated by signal ${viewer.signal}`;
  }
  return undefined;
}

async function openControlVncViewer(port: number): Promise<{
  viewer: Awaited<ReturnType<typeof openVncViewer>>;
  viewerError?: string;
}> {
  try {
    return { viewer: await openVncViewer({ port, waitForExit: true, includeTunnelHint: false }) };
  } catch (error) {
    return {
      viewer: { opened: false, endpoint: `vnc://127.0.0.1:${port}` },
      viewerError: error instanceof Error ? error.message : String(error),
    };
  }
}

interface ControlledViewerRunOptions {
  handle: HumanTakeoverHandle;
  port: number;
  hadVnc: boolean;
  registryEnv: NodeJS.ProcessEnv;
  spawnWatchdog: SpawnWatchdogFn;
  beforeRelease: EndHumanTakeoverOptions["beforeRelease"];
  existingWatchdog?: TakeoverWatchdogHandle;
}

async function runControlledViewer(opts: ControlledViewerRunOptions): Promise<{
  viewer: Awaited<ReturnType<typeof openVncViewer>>;
  reason: TakeoverEndReason;
  screenshotPath?: string;
  vncStopped?: boolean;
  vncState?: TakeoverVncState;
  viewerError?: string;
}> {
  const { handle, port, hadVnc, registryEnv, spawnWatchdog, beforeRelease, existingWatchdog } = opts;
  let cancelled = false;
  let leaseLost = false;
  let teardownFailed = false;
  const onSignal = (): void => { cancelled = true; };
  for (const signal of TAKEOVER_SIGNALS) process.on(signal, onSignal);

  let ending: Promise<EndHumanTakeoverResult> | undefined;
  const endOnce = (reason: TakeoverEndReason, restoreReadOnlyVnc?: boolean): Promise<EndHumanTakeoverResult> => {
    if (ending === undefined) {
      const opts: EndHumanTakeoverOptions = {
        registryEnv,
        reason,
        beforeRelease,
        keepLeaseOnHookFailure: true,
      };
      if (restoreReadOnlyVnc === false) opts.restoreReadOnlyVnc = false;
      ending = endHumanTakeover(handle, opts);
    }
    return ending;
  };

  const held = holdHumanLease(handle, {
    registryEnv, spawnWatchdog, existingWatchdog,
    onLost: () => { leaseLost = true; void endOnce("timeout", hadVnc).catch(() => {}); },
  });

  try {
    const { viewer, viewerError } = await openControlVncViewer(port);
    const reason: TakeoverEndReason = leaseLost ? "timeout" : cancelled ? "cancelled" : "return";
    const failed = controlViewerFailureDetail(viewer, reason, viewerError) !== undefined;
    try {
      const result = await endOnce(reason, failed ? hadVnc : true);
      return {
        viewer,
        reason,
        screenshotPath: result.screenshotPath,
        vncStopped: result.vncStopped,
        vncState: result.vncState,
        viewerError,
      };
    } catch (error) {
      teardownFailed = true;
      if (error instanceof BrowserRestoreError) {
        return { viewer, reason, viewerError };
      }
      throw error;
    }
  } catch (error) {
    teardownFailed = true;
    throw error;
  } finally {
    // If teardown failed (e.g. writable VNC could not be stopped), stop renewing
    // but keep the crash-recovery watchdog alive until recovery confirms stop (#369).
    if (teardownFailed) held.stopRenewing();
    else held.stop();
    for (const signal of TAKEOVER_SIGNALS) process.off(signal, onSignal);
  }
}

class BrowserRestoreError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "BrowserRestoreError";
  }
}

/** Reopens a browser session under DevTools, and keeps a failure for the report. */
function browserRestore(registryEnv: NodeJS.ProcessEnv): {
  hook(handle: HumanTakeoverHandle): Promise<void>;
  errors(): string[];
} {
  let failure: string | undefined;
  return {
    async hook(handle) {
      try {
        await restoreCdpBrowser(handle.sessionId, registryEnv);
      } catch (error) {
        failure = `Browser for session ${handle.sessionId} could not reopen under DevTools: ` +
          (error instanceof Error ? error.message : String(error));
        throw new BrowserRestoreError(failure, error);
      }
    },
    errors: () => (failure === undefined ? [] : [failure]),
  };
}

function controlVncOutcomeNote(
  hadVnc: boolean,
  vncStopped: boolean | undefined,
  vncState: TakeoverVncState | undefined,
): string {
  if (vncState === "stopped" || vncStopped === true) {
    return hadVnc
      ? "The previous read-only VNC server could not be restarted; no VNC server is running for this session."
      : "The VNC server started for this attempt was stopped.";
  }
  if (vncState === "read-only") {
    return hadVnc
      ? "The existing read-only VNC server remains running for this session."
      : "A read-only VNC server remains running until the session is destroyed.";
  }
  return "The VNC server state could not be confirmed; it may remain running until the session is destroyed.";
}

function failedControlViewerResult(opts: {
  sessionId: string;
  hadVnc: boolean;
  vncStopped: boolean | undefined;
  vncState: TakeoverVncState | undefined;
  opened: boolean;
  detail: string;
  viewerError: string | undefined;
  data: Record<string, unknown>;
  restoreErrors: string[];
}): CommandResult {
  const { sessionId, hadVnc, vncStopped, vncState, opened, detail, viewerError, data, restoreErrors } = opts;
  const vncNote = controlVncOutcomeNote(hadVnc, vncStopped, vncState);
  const headline = viewerError !== undefined
    ? `VNC viewer failed to launch for session ${sessionId}: ${viewerError}. Control was ended. ${vncNote}`
    : !opened
      ? `No writable VNC viewer could be opened for session ${sessionId}; ` +
        `control was granted and immediately returned. ${vncNote} ${detail}`.trim()
      : `VNC viewer for session ${sessionId} failed (${detail}); control was ended. ${vncNote}`;
  return {
    data,
    errors: [headline, ...restoreErrors],
  };
}

function controlViewerPreflightFailure(
  sessionId: string,
  registryEnv: NodeJS.ProcessEnv,
): CommandResult | undefined {
  // Check for a graphical session and VNC client before acquiring a lease or
  // starting x11vnc so a missing client never leaves a stray read-only server
  // or suggests tunneling to one (#369).
  const hasGui = hasGraphicalSession(registryEnv);
  const hasClient = detectVncViewer(registryEnv) !== null;
  if (hasGui && hasClient) return undefined;
  const guidance = missingVncViewerGuidance({ hasGui, hasClient, includeTunnelHint: false });
  return {
    data: { sessionId, opened: false, guidance },
    errors: [`No writable VNC viewer could be opened for session ${sessionId}. ${guidance}`],
  };
}

function controlViewerData(
  sessionId: string,
  handle: Extract<HumanTakeoverHandle, { transport?: "x11vnc" }>,
  controlled: Awaited<ReturnType<typeof runControlledViewer>>,
): Record<string, unknown> {
  const { viewer, reason, screenshotPath, vncStopped, vncState, viewerError } = controlled;
  return {
    sessionId,
    leaseId: handle.leaseId,
    vncPid: handle.vncPid,
    vncPort: handle.vncPort,
    opened: viewer.opened,
    endpoint: viewer.endpoint,
    controlReason: reason,
    ...(viewer.viewer !== undefined ? { viewer: viewer.viewer } : {}),
    ...(viewer.exitCode !== undefined ? { viewerExitCode: viewer.exitCode } : {}),
    ...(viewer.signal !== undefined ? { viewerSignal: viewer.signal } : {}),
    ...(viewer.guidance !== undefined ? { guidance: viewer.guidance } : {}),
    ...(viewerError !== undefined ? { viewerError } : {}),
    ...(vncStopped !== undefined ? { vncStopped } : {}),
    ...(vncState !== undefined ? { vncState } : {}),
    ...(screenshotPath !== undefined ? { resumeScreenshot: screenshotPath } : {}),
  };
}

async function startWatchedControlTakeover(
  sessionId: string,
  registryEnv: NodeJS.ProcessEnv,
  spawnWatchdog: SpawnWatchdogFn,
): Promise<{
  handle: Extract<HumanTakeoverHandle, { transport?: "x11vnc" }>;
  watchdog: TakeoverWatchdogHandle | undefined;
}> {
  let startupWatchdog: TakeoverWatchdogHandle | undefined;
  let rollbackArmed = false;
  try {
    const handle = await startHumanTakeover(sessionId, {
      registryEnv,
      onLeaseAcquired: (lease) => {
        startupWatchdog = spawnWatchdog(lease);
      },
      afterLease: (lease) => enterPlainBrowser(lease.sessionId, registryEnv),
      beforeStaleRelease: async (id) => {
        await restoreCdpBrowser(id, registryEnv);
      },
      rollbackAfterLease: (lease) => restoreCdpBrowser(lease.sessionId, registryEnv),
      onRollbackFailed: (lease) => {
        rollbackArmed = true;
        if (lease.unstoppedVnc !== undefined || startupWatchdog === undefined) {
          startupWatchdog?.kill();
          startupWatchdog = spawnWatchdog(lease);
        }
      },
    });
    return { handle, watchdog: startupWatchdog };
  } catch (error) {
    if (!rollbackArmed) startupWatchdog?.kill();
    throw error;
  }
}

async function watchWithControl(
  sessionId: string,
  registryEnv: NodeJS.ProcessEnv,
  spawnWatchdog: SpawnWatchdogFn,
): Promise<CommandResult> {
  const preflight = controlViewerPreflightFailure(sessionId, registryEnv);
  if (preflight !== undefined) return preflight;
  const preHadVnc = (await getSession(sessionId, registryEnv))?.desktop?.vncPid !== undefined;
  const { handle, watchdog: startupWatchdog } = await startWatchedControlTakeover(
    sessionId,
    registryEnv,
    spawnWatchdog,
  );
  const hadVnc = handle.hadReadOnlyVnc ?? preHadVnc;
  const restore = browserRestore(registryEnv);

  let controlled: Awaited<ReturnType<typeof runControlledViewer>>;
  try {
    controlled = await runControlledViewer({
      handle,
      port: handle.vncPort,
      hadVnc,
      registryEnv,
      spawnWatchdog,
      beforeRelease: restore.hook,
      existingWatchdog: startupWatchdog,
    });
  } catch (error) {
    throw error instanceof Error
      ? new Error(`Human takeover for session ${sessionId} ended abnormally: ${error.message}`)
      : error;
  }
  const { viewer, reason, screenshotPath, vncStopped, vncState, viewerError } = controlled;
  const data = controlViewerData(sessionId, handle, controlled);

  const failureDetail = controlViewerFailureDetail(viewer, reason, viewerError);
  if (failureDetail !== undefined) {
    return failedControlViewerResult({
      sessionId,
      hadVnc,
      vncStopped,
      vncState,
      opened: viewer.opened,
      detail: failureDetail,
      viewerError,
      data,
      restoreErrors: restore.errors(),
    });
  }
  const vncSuffix = vncState === "read-only"
    ? "; VNC is read-only again"
    : vncState === "stopped"
      ? "; VNC is stopped"
      : "";
  const lines = [
    reason === "timeout"
      ? `human control lease for session ${sessionId} could not be renewed and was ended`
      : `human control for session ${sessionId} returned (${reason})${vncSuffix}`,
  ];
  if (screenshotPath !== undefined) {
    lines.push(`resume screenshot recorded: ${screenshotPath}`);
  }
  const errors = restore.errors();
  return errors.length === 0 ? { data, lines } : { data, lines, errors };
}

function remoteViewerResult(
  record: { id: string; projectDir: string; title?: string },
  bridge: EnsuredViewerBridge,
  data: Record<string, unknown>,
  reason: "no-graphical-session" | "no-browser",
): CommandResult {
  // Not a launch: no profile and no record. The page still loads and shows
  // the live view; it simply has no window to resize.
  const sessionId = record.id;
  const url = buildViewerUrl(
    bridge.port, randomBytes(16).toString("hex"), bridge.token, viewerLabel(record.id, record.projectDir), record.title,
  );
  const tunnel =
    `ssh -N -L ${bridge.port}:127.0.0.1:${bridge.port} <host> and open the URL ` +
    "in a browser on that machine. The URL holds a capability token; keep it private.";
  const guidance =
    reason === "no-graphical-session"
      ? `No graphical host session is available. Connect remotely with ${tunnel}`
      : "No supported browser was found on PATH. Install Chromium or Google Chrome, " +
        `or connect remotely with ${tunnel}`;
  return {
    data: { sessionId, opened: false, ...data, url, guidance },
    lines: [`viewer not opened for session ${sessionId}`, `viewer URL: ${url}`, guidance],
  };
}

/**
 * Whether the session ended. Teardown holds the VNC lock until the record
 * is final, so wait for that lock before reading it.
 */
async function sessionEnded(sessionId: string): Promise<boolean> {
  const read = (): ReturnType<typeof getSession> => getSession(sessionId);
  const record = await withSessionVncLock(sessionId, process.env, read).catch(read);
  return record?.status !== "running";
}

async function assertCleanExit(sessionId: string, launched: LaunchedViewerWindow): Promise<void> {
  let failure: string | undefined;
  if (launched.signal !== undefined && launched.signal !== null) {
    failure = `exited on signal ${launched.signal}`;
  } else if (launched.exitCode !== undefined && launched.exitCode !== 0) {
    failure = `exited with code ${String(launched.exitCode)}`;
  }
  if (failure === undefined) return;
  const outcome = (await sessionEnded(sessionId))
    ? "the session ended"
    : "the session, VNC server and viewer bridge remain running";
  throw new Error(`Viewer browser for session ${sessionId} ${failure}; ${outcome}`);
}

/**
 * Passive watch (pickforge/pickforge#207): the read-only VNC server, the
 * loopback viewer bridge, and a browser window on the bundled noVNC page.
 * The token never appears in the result once a window opened.
 */
async function watchWithBrowser(
  record: { id: string; projectDir: string; desktop?: DesktopSessionInfo },
  waitForExit: boolean,
): Promise<CommandResult> {
  const vnc = await ensureSessionVnc(record.id, {
    beforeRelease: async (sessionId) => {
      await restoreCdpBrowser(sessionId, process.env);
    },
  });
  const bridge = await ensureViewerBridge(record.id);
  const endpoints = {
    bridgePort: bridge.port,
    bridgeReused: bridge.reused,
    vncPid: vnc.pid,
    vncPort: vnc.port,
    vncReused: vnc.reused,
  };
  if (!hasGraphicalSession()) {
    return remoteViewerResult(record, bridge, endpoints, "no-graphical-session");
  }
  const browser = detectViewerBrowser();
  if (browser === null) {
    return remoteViewerResult(record, bridge, endpoints, "no-browser");
  }
  const launched = await launchViewerWindow({
    sessionId: record.id,
    desktop: record.desktop,
    bridgePort: bridge.port,
    token: bridge.token,
    browser,
    waitForExit,
  });
  const data: Record<string, unknown> = {
    sessionId: record.id,
    opened: true,
    browser: launched.browser,
    launchId: launched.launchId,
    adapter: launched.adapter,
    ...endpoints,
  };
  if (launched.exitCode !== undefined) data.exitCode = launched.exitCode;
  if (launched.signal !== undefined && launched.signal !== null) data.signal = launched.signal;
  // An automatic launch reports an exit only when it saw one during placement.
  await assertCleanExit(record.id, launched);
  if (!waitForExit) {
    return {
      data,
      lines: [
        `viewer opened for session ${record.id} (${launched.browser}, adapter ${launched.adapter}); ` +
          "the session and VNC server remain independent",
      ],
    };
  }
  return {
    data,
    lines: [`viewer closed for session ${record.id}; the session and VNC server remain running`],
  };
}

async function waitForNativeViewer(sessionId: string, host: NativeViewerHostIdentity): Promise<void> {
  let interrupted = false;
  let stopping: Promise<void> | undefined;
  let stopFailure: unknown;
  const stop = (): void => { interrupted = true; stopping ??= stopNativeViewerHost(sessionId).catch((error: unknown) => { stopFailure = error; }); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    while (!interrupted && processIdentityMatches({ pid: host.pid, startTicks: host.startTicks })) await sleep(100);
    await stopping;
    if (stopFailure !== undefined) throw stopFailure;
  } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
}

async function tryNativeViewer(sessionId: string, binary: string, control = false): Promise<NativeViewerHostIdentity | undefined> {
  try {
    const cliEntry = process.argv[1];
    if (cliEntry === undefined) throw new Error("CLI entry point unavailable");
    return await startNativeViewerHost({
      sessionId,
      cliEntry,
      binary,
      version: nativeViewerVersion,
      control,
      beforeStaleRelease: async (id) => {
        await restoreCdpBrowser(id, process.env);
      },
    });
  } catch (error) {
    if (control || error instanceof HumanLeaseHeldError) throw error;
    console.error(`Native viewer unavailable: ${error instanceof Error ? error.message : String(error)}`);
    const existing = await findNativeViewerHost(sessionId);
    return existing?.version === nativeViewerVersion ? existing : undefined;
  }
}

export async function watchDesktopSession(
  opts: WatchOptions,
): Promise<CommandResult> {
  const record = await resolveDesktopCapableSession(opts.session, {
    projectDir: resolveProjectDir(opts),
  });
  if (opts.control === true && opts.waitForViewerExit === false) {
    throw new Error("--control requires waiting for the viewer to exit, to know when to end human control");
  }
  const binary = await detectNativeViewer();
  const host = binary === null ? undefined : await tryNativeViewer(record.id, binary, opts.control === true);
  if (host !== undefined) {
    const data = { sessionId: record.id, opened: true, viewer: "native", launchId: host.launchId,
      hostPid: host.pid, viewerPid: host.viewerPid };
    if (opts.waitForViewerExit !== false) {
      await waitForNativeViewer(record.id, host);
    }
    return { data, lines: [`native viewer ${opts.waitForViewerExit === false ? "opened" : "closed"} for session ${record.id}`] };
  }
  if (opts.control === true) {
    return watchWithControl(record.id, process.env, opts._spawnWatchdog ?? defaultSpawnWatchdog);
  }
  return watchWithBrowser(record, opts.waitForViewerExit !== false);
}

export async function runWatch(opts: WatchOptions): Promise<number> {
  return runReported(opts, () => watchDesktopSession(opts));
}
