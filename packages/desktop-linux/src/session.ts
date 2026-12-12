import {
  REAPER_CLEANUP_PENDING_META_KEY,
  clearStaleHumanLease,
  checkHumanLeaseBusy,
  desktopHomePolicy,
  HumanControlActiveError,
  createContainmentScope,
  createSession,
  destroyContainmentScope,
  ensureContainmentScope,
  destroySessionRecord,
  retainSessionLogs,
  getSession,
  identityIsAlive,
  isHumanLeaseStale,
  isPidAlive,
  isProcessGroupAlive,
  processIdentityMatches,
  reapDeadRunningSessions,
  readHumanLease,
  readHumanLeaseRaw,
  recordTakeoverEvidence,
  sessionDataDir,
  stopProcessGroupVerified,
  updateSession,
  withAgentPermit,
  withHumanLeaseCoordLock,
  withSessionStartupPermit,
  withSessionVncLock,
  stopSessionAgentInput,
  markSessionCleanupPendingIfInputClosed,
  SESSION_DESTROY_DRAIN_TIMEOUT_MS,
  type ContainmentScope,
  type DesktopSessionInfo,
  type DesktopHomePolicy,
  type EnvLike,
  type HumanLease,
  type LocalSessionTeardownFinalizer,
  type SessionRecord,
  type SessionVncLockOptions,
} from "@pickforge/lab-core";
import { releaseStuckInput } from "./stuck-input.js";
import { createIsolatedDesktopEnvironment } from "./environment.js";
import {
  XvfbStartError,
  inspectDisplayRelease,
  isDisplayAlive,
  startXvfb,
  type XvfbHandle,
  type XvfbPartialStart,
} from "./display.js";
import {
  createDesktopRuntimeDir,
  desktopRuntimeLayout,
  removeDesktopRuntimeDir,
  type DesktopRuntimeLayout,
} from "./runtime.js";
import {
  VncStartError,
  detectVncBinary,
  startVnc,
  type VncGateTarget,
  type VncHandle,
  type VncPartialStart,
} from "./vnc.js";
import { readViewerHostFileIfPresent, stopSessionViewer } from "./viewer-state.js";

export {
  SESSION_VNC_LOCK_TIMEOUT_MS,
  withSessionVncLock,
  type SessionVncLockOptions,
} from "@pickforge/lab-core";

export interface CreateDesktopSessionOptions {
  projectDir: string;
  registryEnv?: EnvLike;
  env?: EnvLike;
  width?: number;
  height?: number;
  vnc?: boolean;
  vncControl?: boolean;
  /** Opt in once, at creation. Running sessions never change policy. */
  inheritHome?: boolean;
  /** Human-readable activity title, already parsed. */
  title?: string;
}

export interface DesktopSessionHandle {
  id: string;
  display: string;
  xvfbPid: number;
  runtimeDir: string;
  containment: ContainmentScope;
  vncPid?: number;
  vncStartTimeTicks?: number;
  vncPort?: number;
  vncViewOnly?: boolean;
  logDir: string;
}

export interface DesktopSessionStatus {
  record: SessionRecord;
  homePolicy?: DesktopHomePolicy;
  xvfbAlive: boolean;
  vncAlive: boolean;
  displayAlive: boolean;
}

export interface EnsureSessionVncOptions {
  registryEnv?: EnvLike;
  env?: EnvLike;
  /** Runs after verified stale transport shutdown and before clearing a stale lease (#369). */
  beforeRelease?: (sessionId: string) => Promise<void>;
}

export interface EnsuredSessionVnc {
  pid: number;
  port: number;
  reused: boolean;
}

export function desktopSessionLogDir(
  id: string,
  registryEnv: EnvLike = process.env,
): string {
  return sessionDataDir(id, registryEnv);
}

interface DesktopStartupState {
  homePolicy: "private" | "inherit";
  runtime: DesktopRuntimeLayout;
  containment: ContainmentScope;
  xvfb?: XvfbHandle;
  xvfbPartial?: XvfbPartialStart;
  vnc?: VncHandle;
  vncPartial?: VncPartialStart;
}

export interface StartSessionVncOptions {
  /** Internal takeover authority for private control infrastructure only. */
  humanLeaseId?: string;
  /** Creation already holds its startup permit through ownership publication. */
  starting?: boolean;
  display: string;
  port?: number;
  env?: EnvLike;
  viewOnly: boolean;
  /** Runs with the pipe-gated launcher identity before x11vnc is exec'd (#369). */
  beforeExec?: (gate: VncGateTarget) => Promise<void>;
}

/**
 * The one way x11vnc is started for a session, whether at create time, by
 * `desktop watch`, or by a human takeover and its revert: every path attaches
 * the session's own runtime directory and D-Bus endpoints (#86), so a server
 * started after create never keeps the caller's `XDG_RUNTIME_DIR` or bus
 * addresses. The layout is derived from the session directory, never read back
 * from the record.
 */
async function assertHumanVncAuthority(
  id: string,
  registryEnv: EnvLike,
  humanLeaseId: string,
  viewOnly: boolean,
): Promise<void> {
  const lease = viewOnly
    ? await readHumanLease(id, registryEnv)
    : await checkHumanLeaseBusy(id, registryEnv);
  const staleWritable = !viewOnly && lease !== undefined && isHumanLeaseStale(lease);
  if (lease?.leaseId !== humanLeaseId || lease.ownerPid !== process.pid || staleWritable) {
    throw new Error(`Human lease authority lost for session ${id}`);
  }
}

export async function startSessionVnc(
  id: string,
  registryEnv: EnvLike,
  opts: StartSessionVncOptions,
): Promise<VncHandle> {
  const record = await getSession(id, registryEnv);
  const policy = record?.type === "browser" ? "private" : desktopHomePolicy(record?.desktop);
  if (policy !== "private" && policy !== "inherit") {
    throw new Error(`Session ${id} has ${policy} home policy; recreate it before starting managed processes`);
  }
  const start = async () => {
    const logDir = desktopSessionLogDir(id, registryEnv);
    const runtime = desktopRuntimeLayout(logDir);
    await createDesktopRuntimeDir(runtime);
    // VNC is control infrastructure, not an inherited application. It always
    // uses private storage, including during a human lease. The session's
    // immutable application policy is unchanged; app starts retain permits.
    return startVnc({
      display: opts.display,
      port: opts.port,
      logDir,
      env: opts.env,
      viewOnly: opts.viewOnly,
      runtime,
      homePolicy: "private",
      beforeExec: opts.beforeExec,
    });
  };
  if (opts.humanLeaseId !== undefined) {
    await assertHumanVncAuthority(id, registryEnv, opts.humanLeaseId, opts.viewOnly);
    return start();
  }
  // Creation holds its startup permit through VNC ownership publication.
  if (opts.starting === true) {
    if (record?.status !== "starting") {
      throw new Error(`Session ${id} is not starting; startup VNC authority is unavailable`);
    }
    return start();
  }
  if (policy !== "inherit") return start();
  return withAgentPermit(id, registryEnv, start);
}

function requireVncBinary(opts: CreateDesktopSessionOptions): void {
  if (detectVncBinary({ ...process.env, ...opts.env }) === null) {
    throw new Error(
      "VNC was requested but x11vnc was not found on PATH; install x11vnc to enable it",
    );
  }
}

function runningDesktopInfo(
  state: DesktopStartupState,
  xvfb: XvfbHandle,
  viewOnly: boolean,
): DesktopSessionInfo {
  const desktop: DesktopSessionInfo = {
    display: xvfb.display,
    xvfbPid: xvfb.pid,
    xvfbStartTimeTicks: xvfb.startTimeTicks,
    homePolicy: state.homePolicy,
    runtimeDir: state.runtime.runtimeDir,
    containment: state.containment,
    vncControl: state.vnc !== undefined && !viewOnly,
    width: xvfb.width,
    height: xvfb.height,
  };
  if (state.vnc !== undefined) {
    desktop.vncPid = state.vnc.pid;
    desktop.vncStartTimeTicks = state.vnc.startTimeTicks;
    desktop.vncPort = state.vnc.port;
    desktop.vncViewOnly = viewOnly;
  }
  return desktop;
}

async function startSessionXvfb(
  recordId: string,
  opts: CreateDesktopSessionOptions,
  state: DesktopStartupState,
  registryEnv: EnvLike,
): Promise<XvfbHandle> {
  try {
    return await startXvfb({
      width: opts.width,
      height: opts.height,
      logDir: desktopSessionLogDir(recordId, registryEnv),
      env: createIsolatedDesktopEnvironment(":0", { ...process.env, ...opts.env }, {
        runtime: state.runtime,
        homePolicy: state.homePolicy,
      }),
      onSpawn: async (partial) => {
        state.xvfbPartial = partial;
        await updateSession(
          recordId,
          {
            desktop: {
              display: partial.display,
              xvfbPid: partial.pid,
              xvfbStartTimeTicks: partial.startTimeTicks,
              homePolicy: state.homePolicy,
              runtimeDir: state.runtime.runtimeDir,
              containment: state.containment,
              width: partial.width,
              height: partial.height,
            },
          },
          registryEnv,
        );
      },
    });
  } catch (error) {
    if (error instanceof XvfbStartError && error.partial !== undefined) {
      state.xvfbPartial = error.partial;
    }
    throw error;
  }
}

/**
 * Whether no x11vnc this create started is still running. A startup that threw
 * after spawning reports through its partial handle: `startVnc` has already
 * stopped that process group, and `cleanupConfirmed` is the only honest answer
 * about whether it succeeded. Assuming "no handle means nothing to stop" is
 * what would let rollback delete the runtime under a live server.
 */
async function stopStartupVnc(
  recordId: string,
  state: DesktopStartupState,
): Promise<boolean> {
  if (state.vnc === undefined) {
    return state.vncPartial?.cleanupConfirmed ?? true;
  }
  return stopOwnedSessionVnc(recordId, {
    display: state.xvfb?.display ?? state.xvfbPartial?.display ?? ":0",
    vncPid: state.vnc.pid,
    vncStartTimeTicks: state.vnc.startTimeTicks,
  })
    .then(() => true)
    .catch(() => false);
}

async function stopStartupXvfb(state: DesktopStartupState): Promise<boolean> {
  const xvfb = state.xvfb;
  if (xvfb === undefined) return state.xvfbPartial?.cleanupConfirmed ?? true;
  try {
    const result = await stopProcessGroupVerified({
      pid: xvfb.pid,
      startTicks: xvfb.startTimeTicks,
    });
    const processGone =
      result.outcome === "terminated" || result.outcome === "already-dead";
    return (
      processGone &&
      inspectDisplayRelease(xvfb.display, {
        pid: xvfb.pid,
        startTicks: xvfb.startTimeTicks,
      }).released
    );
  } catch {
    return false;
  }
}

/** Error-path VNC identity, from a started server or a failed startup. */
function pendingVncInfo(
  state: DesktopStartupState,
): Partial<DesktopSessionInfo> {
  const vnc = state.vnc ?? state.vncPartial;
  if (vnc === undefined) return {};
  const startTicks =
    state.vnc?.startTimeTicks ?? state.vncPartial?.startTimeTicks;
  return {
    vncPid: vnc.pid,
    ...(startTicks === undefined ? {} : { vncStartTimeTicks: startTicks }),
  };
}

/** Error-path desktop info: keep every identity a later reaper retry needs. */
function pendingDesktopInfo(
  state: DesktopStartupState,
): DesktopSessionInfo | undefined {
  const known = state.xvfb ?? state.xvfbPartial;
  if (known === undefined) return undefined;
  const startTicks =
    state.xvfbPartial?.pid === known.pid
      ? state.xvfbPartial.startTimeTicks
      : state.xvfb?.startTimeTicks;
  return {
    display: known.display,
    xvfbPid: known.pid,
    ...(startTicks === undefined ? {} : { xvfbStartTimeTicks: startTicks }),
    ...pendingVncInfo(state),
    homePolicy: state.homePolicy,
    runtimeDir: state.runtime.runtimeDir,
    containment: state.containment,
    width: known.width,
    height: known.height,
  };
}

/**
 * Roll a failed create back. Contained apps and the runtime directory are only
 * cleaned up once the processes that could still be using them are confirmed
 * gone; otherwise the record keeps every identity and is marked for a reaper
 * retry rather than silently dropped.
 */
async function rollbackFailedCreate(
  record: SessionRecord,
  state: DesktopStartupState,
  registryEnv: EnvLike,
): Promise<void> {
  try {
    await stopSessionAgentInput(record.id, registryEnv);
  } catch (error) {
    await updateSession(record.id, {
      status: "error",
      desktop: pendingDesktopInfo(state),
      meta: { ...record.meta, [REAPER_CLEANUP_PENDING_META_KEY]: true },
    }, registryEnv).catch(() => {});
    throw error;
  }
  const vncGone = await stopStartupVnc(record.id, state);
  const xvfbGone = await stopStartupXvfb(state);
  const contained = await destroyContainmentScope(state.containment);
  const runtimeRemoved =
    contained.confirmed &&
    vncGone &&
    xvfbGone &&
    (
      await removeDesktopRuntimeDir(
        desktopSessionLogDir(record.id, registryEnv),
        state.runtime.runtimeDir,
      )
    ).removed;
  const cleanupComplete =
    vncGone && xvfbGone && contained.confirmed && runtimeRemoved;
  const pending = pendingDesktopInfo(state);
  const clearedMeta = { ...record.meta };
  delete clearedMeta[REAPER_CLEANUP_PENDING_META_KEY];
  await updateSession(
    record.id,
    cleanupComplete
      ? { status: "error", desktop: undefined, meta: clearedMeta }
      : {
          status: "error",
          meta: {
            ...record.meta,
            [REAPER_CLEANUP_PENDING_META_KEY]: true,
          },
          ...(pending === undefined ? {} : { desktop: pending }),
        },
    registryEnv,
  ).catch(() => {});
}

async function recordPendingStartup(record: SessionRecord, state: DesktopStartupState, env: EnvLike): Promise<void> {
  await updateSession(record.id, {
    status: "error",
    desktop: pendingDesktopInfo(state),
    meta: { ...record.meta, [REAPER_CLEANUP_PENDING_META_KEY]: true },
  }, env);
}

async function startDesktopSession(
  record: SessionRecord,
  opts: CreateDesktopSessionOptions,
  state: DesktopStartupState,
  registryEnv: EnvLike,
  checkInput: () => Promise<void>,
): Promise<DesktopSessionHandle> {
  await checkInput();
  await createDesktopRuntimeDir(state.runtime);
  const xvfb = await startSessionXvfb(record.id, opts, state, registryEnv);
  state.xvfb = xvfb;
  const viewOnly = opts.vncControl !== true;
  if (opts.vnc === true || opts.vncControl === true) {
    await checkInput();
    state.vnc = await startSessionVnc(record.id, registryEnv, {
      display: xvfb.display,
      env: opts.env,
      viewOnly,
      starting: true,
    }).catch((error: unknown) => {
      // A failed startup still owns whatever it spawned: keep the partial so
      // rollback can decide about the runtime dir and the retry record.
      if (error instanceof VncStartError && error.partial !== undefined) {
        state.vncPartial = error.partial;
      }
      throw error;
    });
  }
  const desktop = runningDesktopInfo(state, xvfb, viewOnly);
  // Publish owned resources while the startup permit still protects them.
  await updateSession(record.id, { desktop }, registryEnv);
  await checkInput();
  await updateSession(record.id, { status: "running" }, registryEnv);

  const handle: DesktopSessionHandle = {
    id: record.id,
    display: xvfb.display,
    xvfbPid: xvfb.pid,
    runtimeDir: state.runtime.runtimeDir,
    containment: state.containment,
    logDir: desktopSessionLogDir(record.id, registryEnv),
  };
  if (state.vnc !== undefined) {
    handle.vncPid = state.vnc.pid;
    handle.vncStartTimeTicks = state.vnc.startTimeTicks;
    handle.vncPort = state.vnc.port;
    handle.vncViewOnly = viewOnly;
  }
  return handle;
}

export async function createDesktopSession(
  opts: CreateDesktopSessionOptions,
): Promise<DesktopSessionHandle> {
  const registryEnv = opts.registryEnv ?? process.env;
  const wantsVnc = opts.vnc === true || opts.vncControl === true;
  if (wantsVnc) requireVncBinary(opts);
  await reapDeadRunningSessions(registryEnv, {
    desktop: {
      teardown: (id, finalize, options) =>
        teardownDesktopSession(id, registryEnv, finalize, options),
    },
  });
  const record = await createSession(
    { type: "desktop", projectDir: opts.projectDir, ...(opts.title === undefined ? {} : { title: opts.title }) },
    registryEnv,
  );
  const logDir = desktopSessionLogDir(record.id, registryEnv);
  const state: DesktopStartupState = {
    homePolicy: opts.inheritHome === true ? "inherit" : "private",
    runtime: desktopRuntimeLayout(logDir),
    containment: createContainmentScope({ id: record.id }),
  };

  try {
    return await withSessionStartupPermit(record.id, registryEnv, async (checkInput) => {
      try {
        return await startDesktopSession(record, opts, state, registryEnv, checkInput);
      } catch (error) {
        // Preserve partial ownership before releasing the startup permit.
        await recordPendingStartup(record, state, registryEnv).catch(() => {});
        throw error;
      }
    });
  } catch (error) {
    try {
      await withSessionVncLock(record.id, registryEnv, async () => {
        if (await getSession(record.id, registryEnv) !== undefined) {
          await rollbackFailedCreate(record, state, registryEnv);
        }
      });
    } catch (cleanup) {
      await markSessionCleanupPendingIfInputClosed(record.id, registryEnv).catch(() => {});
      throw new AggregateError([error, cleanup], `${asError(error).message}; ${asError(cleanup).message}`, { cause: error });
    }
    throw error;
  }
}

export interface SessionTeardownOptions extends SessionVncLockOptions {
  inputDrainTimeoutMs?: number;
}

async function stopSingleOwnedVnc(
  id: string,
  pid: number,
  startTicks: number | undefined,
): Promise<void> {
  if (startTicks === undefined) {
    if (isPidAlive(pid) || isProcessGroupAlive(pid)) {
      throw new Error(
        `Refusing to stop x11vnc (pid ${pid}) for ${id}: process identity is unavailable`,
      );
    }
    return;
  }
  const result = await stopProcessGroupVerified({ pid, startTicks });
  if (result.outcome === "terminated" || result.outcome === "already-dead") return;
  if (result.outcome === "reused") {
    if (!isPidAlive(pid)) {
      throw new Error(
        `Cannot confirm x11vnc process group (pid ${pid}) for ${id} stopped: group members still running`,
      );
    }
    throw new Error(
      `Refusing to stop x11vnc (pid ${pid}) for ${id}: process identity does not match`,
    );
  }
  throw new Error(
    `x11vnc process group (pid ${pid}) for ${id} could not be confirmed stopped (${result.outcome})`,
  );
}

export async function stopOwnedSessionVnc(
  id: string,
  desktop: Partial<DesktopSessionInfo> | undefined,
  registryEnv?: EnvLike,
): Promise<void> {
  if (desktop?.vncPid !== undefined) {
    await stopSingleOwnedVnc(id, desktop.vncPid, desktop.vncStartTimeTicks);
  }
  if (registryEnv === undefined) return;
  const lease = await readHumanLease(id, registryEnv).catch(() => undefined);
  if (lease?.vncPid === undefined) return;
  const sameAsDesktop =
    lease.vncPid === desktop?.vncPid &&
    lease.vncStartTimeTicks === desktop?.vncStartTimeTicks;
  if (!sameAsDesktop) {
    await stopSingleOwnedVnc(id, lease.vncPid, lease.vncStartTimeTicks);
  }
}

async function stopRecordedViewer(lease: HumanLease): Promise<boolean> {
  if (lease.viewerPid === undefined || lease.viewerStartTicks === undefined) return false;
  const identity = { pid: lease.viewerPid, startTicks: lease.viewerStartTicks };
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!processIdentityMatches(identity)) return true;
    try { process.kill(identity.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    const deadline = Date.now() + 1_000;
    while (processIdentityMatches(identity) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (processIdentityMatches(identity)) throw new Error("Cannot recover viewer takeover: recorded viewer survived");
  return true;
}

async function stopStaleVncTarget(
  id: string,
  desktop: DesktopSessionInfo,
  pid: number | undefined,
  startTicks: number | undefined,
): Promise<void> {
  if (pid === undefined) return;
  if (startTicks === undefined) {
    await stopOwnedSessionVnc(id, { ...desktop, vncPid: pid, vncStartTimeTicks: undefined });
    return;
  }
  // Use the zombie-aware group verifier: a zombie leader with matching startTicks
  // is signaled as a group until every member exits; only a live process with a
  // mismatched identity (genuine PID reuse, which Linux permits only after the
  // old process group is empty) is skipped untouched (#369).
  const result = await stopProcessGroupVerified({ pid, startTicks });
  if (result.outcome === "terminated" || result.outcome === "already-dead") return;
  if (result.outcome === "reused" && isPidAlive(pid)) return;
  throw new Error(
    `Cannot confirm stale x11vnc process group (pid ${pid}) for ${id} stopped (${result.outcome})`,
  );
}

async function stopStaleViewerOwner(lease: HumanLease): Promise<void> {
  const result = lease.ownerStartTicks === undefined ? undefined :
    await stopProcessGroupVerified({ pid: lease.ownerPid, startTicks: lease.ownerStartTicks });
  const groupStopped = result?.outcome === "terminated" || result?.outcome === "already-dead";
  // A viewer may outlive its host or belong to a host that is not a group leader.
  const viewerStopped = await stopRecordedViewer(lease);
  if (viewerStopped || groupStopped) return;
  if (!isPidAlive(lease.ownerPid) && !isProcessGroupAlive(lease.ownerPid)) return;
  throw new Error(`Cannot recover viewer takeover: owner process group ${result?.outcome ?? "has no process identity"}`);
}

/**
 * Recover a takeover whose owner died or heartbeat expired. Viewer recovery
 * stops the verified owner group and releases held input. VNC recovery stops
 * the recorded writable server and clears its record. Both record recovery
 * evidence and release the stale lease. A live lease is left
 * untouched — this only reclaims genuinely stale state. Exported for
 * `@pickforge/lab-desktop-linux`'s `takeover.ts` (a sibling module,
 * imported one-directionally from here to avoid a cycle since `takeover.ts`
 * already depends on this file's VNC primitives). Assumes the caller already
 * holds the session's VNC lock (`withSessionVncLock`).
 */
export interface UnstoppedVncIdentity {
  vncPid: number;
  vncStartTimeTicks?: number;
  vncPort: number;
}

export interface RecoverStaleTakeoverOptions {
  /** Runs after verified transport shutdown and before clearing the stale lease (#369). */
  beforeRelease?: (sessionId: string) => Promise<void>;
  /** Verified writable VNC identity carried by the armed watchdog when lease persistence failed (#369). */
  unstoppedVnc?: UnstoppedVncIdentity;
}

function leaseOwnsDesktopVnc(desktop: DesktopSessionInfo, lease: HumanLease | undefined): boolean {
  if (lease?.vncPid === undefined || desktop.vncPid === undefined) return false;
  if (lease.vncPid !== desktop.vncPid) return false;
  return (
    lease.vncStartTimeTicks === undefined ||
    desktop.vncStartTimeTicks === undefined ||
    lease.vncStartTimeTicks === desktop.vncStartTimeTicks
  );
}

function isLegacyViewerOwnerAlive(lease: HumanLease): boolean {
  const ownerAlive = lease.ownerStartTicks === undefined
    ? isPidAlive(lease.ownerPid) || isProcessGroupAlive(lease.ownerPid)
    : identityIsAlive(lease.ownerPid, lease.ownerStartTicks);
  const viewerAlive = lease.viewerPid !== undefined &&
    identityIsAlive(lease.viewerPid, lease.viewerStartTicks);
  return ownerAlive || viewerAlive;
}

async function clearDesktopVncFields(
  id: string,
  desktop: DesktopSessionInfo,
  registryEnv: EnvLike,
): Promise<void> {
  await updateSession(
    id,
    {
      desktop: {
        ...desktop,
        vncPid: undefined,
        vncStartTimeTicks: undefined,
        vncViewOnly: undefined,
      },
    },
    registryEnv,
  ).catch(() => {});
}

async function stopUnstoppedVncFallback(
  id: string,
  desktop: DesktopSessionInfo,
  unstoppedVnc: UnstoppedVncIdentity | undefined,
  registryEnv: EnvLike,
): Promise<boolean> {
  if (unstoppedVnc === undefined) return false;
  await stopStaleVncTarget(id, desktop, unstoppedVnc.vncPid, unstoppedVnc.vncStartTimeTicks);
  if (desktop.vncPid === unstoppedVnc.vncPid && desktop.vncViewOnly !== true) {
    await clearDesktopVncFields(id, desktop, registryEnv);
    return true;
  }
  return false;
}

async function cleanupWritableDesktopVnc(
  id: string,
  record: SessionRecord,
  desktop: DesktopSessionInfo,
  lease: HumanLease | undefined,
  registryEnv: EnvLike,
): Promise<void> {
  if (leaseOwnsDesktopVnc(desktop, lease)) {
    await stopStaleVncTarget(id, desktop, desktop.vncPid, desktop.vncStartTimeTicks);
    await clearDesktopVncFields(id, desktop, registryEnv);
    return;
  }
  if (lease?.vncPid !== undefined) {
    await stopStaleVncTarget(id, desktop, lease.vncPid, lease.vncStartTimeTicks);
    return;
  }
  // Coordinated leases always record `vncPid` in the lease before updating
  // `desktop`, and `desktop.vncControl === true` explicitly marks `--vnc-control`.
  if (lease?.coordinatedRenewal === true || desktop.vncControl === true) {
    return;
  }
  if (!hasLiveWritableVnc(desktop)) {
    await clearDesktopVncFields(id, desktop, registryEnv);
    return;
  }
  // Legacy takeover crashed between `updateSession` and `renewHumanLease` (#371):
  // stop the orphan when the session is known not to be `--vnc-control`; fail
  // closed when ownership of a pre-existing desktop VNC server is ambiguous.
  if (record.type === "browser" || desktop.vncControl === false) {
    await stopStaleVncTarget(id, desktop, desktop.vncPid, desktop.vncStartTimeTicks);
    await clearDesktopVncFields(id, desktop, registryEnv);
    return;
  }
  throw new Error(
    `Cannot recover stale takeover for ${id}: writable x11vnc (pid ${desktop.vncPid}) ownership is ambiguous`,
  );
}

async function cleanupStaleVncTransport(
  id: string,
  record: SessionRecord,
  desktop: DesktopSessionInfo,
  lease: HumanLease | undefined,
  registryEnv: EnvLike,
  unstoppedVnc?: UnstoppedVncIdentity,
): Promise<void> {
  const clearedDesktop = await stopUnstoppedVncFallback(id, desktop, unstoppedVnc, registryEnv);
  if (!clearedDesktop && desktop.vncPid !== undefined && desktop.vncViewOnly !== true) {
    await cleanupWritableDesktopVnc(id, record, desktop, lease, registryEnv);
  } else if (lease?.vncPid !== undefined) {
    // Crash occurred after recording vncPid in the lease but before updating
    // the desktop record; stop the takeover's VNC without touching unrelated records (#371).
    const alreadyStopped =
      unstoppedVnc !== undefined &&
      unstoppedVnc.vncPid === lease.vncPid &&
      unstoppedVnc.vncStartTimeTicks === lease.vncStartTimeTicks;
    if (!alreadyStopped) {
      await stopStaleVncTarget(id, desktop, lease.vncPid, lease.vncStartTimeTicks);
    }
  }
  if (lease?.vncPending === true && lease.vncPid === undefined && unstoppedVnc === undefined) {
    throw new Error(
      `Cannot recover stale takeover for ${id}: writable x11vnc startup was not confirmed on disk`,
    );
  }
}

async function cleanupStaleLeaseTransport(
  id: string,
  record: SessionRecord,
  lease: HumanLease | undefined,
  registryEnv: EnvLike,
  unstoppedVnc?: UnstoppedVncIdentity,
): Promise<boolean> {
  const desktop = record.desktop;
  if (lease?.inputTransport === "viewer") {
    // An older viewer host does not acquire `withHumanLeaseCoordLock` during
    // heartbeat renewal, so defer destructive recovery while it is still alive
    // until it exits or releases control (#371).
    if (lease.coordinatedRenewal !== true) {
      if (isLegacyViewerOwnerAlive(lease)) return false;
    } else {
      await stopStaleViewerOwner(lease);
    }
    if (desktop?.xvfbPid !== undefined && desktop.xvfbStartTimeTicks !== undefined &&
        processIdentityMatches({ pid: desktop.xvfbPid, startTicks: desktop.xvfbStartTimeTicks })) {
      // Input cleanup cannot keep a stopped viewer's stale lease active.
      await releaseStuckInput(desktop.display, registryEnv).catch(() => {});
    }
    return true;
  }
  if (desktop === undefined) return true;
  await cleanupStaleVncTransport(id, record, desktop, lease, registryEnv, unstoppedVnc);
  return true;
}

function hasLiveWritableVnc(desktop: DesktopSessionInfo | undefined): boolean {
  if (desktop?.vncPid === undefined || desktop.vncViewOnly === true) return false;
  return identityIsAlive(desktop.vncPid, desktop.vncStartTimeTicks);
}

function viewerHostRecordAlive(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pid = parsed.pid;
    const startTicks = parsed.startTicks;
    const viewerPid = parsed.viewerPid;
    const viewerStartTicks = parsed.viewerStartTicks;
    if (typeof pid !== "number" || typeof viewerPid !== "number") return true;
    const hostAlive = identityIsAlive(pid, typeof startTicks === "number" ? startTicks : undefined);
    const viewerAlive = identityIsAlive(
      viewerPid,
      typeof viewerStartTicks === "number" ? viewerStartTicks : undefined,
    );
    return hostAlive || viewerAlive;
  } catch {
    // Fail closed if readiness metadata cannot be parsed while lease is malformed.
    return true;
  }
}

async function hasLiveNativeViewer(id: string, registryEnv: EnvLike): Promise<boolean> {
  try {
    const raw = await readViewerHostFileIfPresent(id, registryEnv);
    if (raw === undefined) return false;
    return viewerHostRecordAlive(raw);
  } catch {
    // Fail closed on unsafe permissions, symlink, FIFO, or unreadable viewer state (#371).
    return true;
  }
}

export async function recoverStaleTakeoverLocked(
  id: string,
  record: SessionRecord,
  registryEnv: EnvLike,
  opts: RecoverStaleTakeoverOptions = {},
): Promise<{ recovered: boolean }> {
  const initial = await readHumanLease(id, registryEnv);
  if (initial !== undefined && !isHumanLeaseStale(initial)) {
    return { recovered: false };
  }

  // Coordinate the final stale check, transport stop, and compare-and-delete
  // with `renewHumanLease` so an in-flight heartbeat renewal cannot race with
  // signaling the live owner (#371).
  const result = await withHumanLeaseCoordLock(id, registryEnv, async () => {
    const snapshot = await readHumanLeaseRaw(id, registryEnv);
    if (snapshot === undefined) return { recovered: false };
    if (snapshot.lease !== undefined && !isHumanLeaseStale(snapshot.lease)) {
      return { recovered: false };
    }

    if (snapshot.lease?.reservationOnly === true) {
      const cleared = await clearStaleHumanLease(id, snapshot.raw, registryEnv);
      return { recovered: cleared };
    }
    if (snapshot.lease === undefined) {
      if (hasLiveWritableVnc(record.desktop) || await hasLiveNativeViewer(id, registryEnv)) {
        // Cannot verify whether a live writable VNC server or live native viewer
        // holds active human input while the lease file is malformed; keep the
        // malformed lease in place until the transport exits (#371).
        return { recovered: false };
      }
      const cleared = await clearStaleHumanLease(id, snapshot.raw, registryEnv);
      return { recovered: cleared };
    }

    const cleaned = await cleanupStaleLeaseTransport(id, record, snapshot.lease, registryEnv, opts.unstoppedVnc);
    if (!cleaned) return { recovered: false };

    if (opts.beforeRelease !== undefined) {
      // Restore external session state (such as Chrome DevTools) after verified
      // VNC/viewer shutdown and before releasing the lease. Propagate errors so
      // the lease stays available for watchdog retry (#369).
      await opts.beforeRelease(id);
    }

    await recordTakeoverEvidence(record.projectDir, id, "takeover_recovered", {
      env: registryEnv,
      status: "error",
    });

    await clearStaleHumanLease(id, snapshot.raw, registryEnv);
    return { recovered: true };
  });
  return result ?? { recovered: false };
}

export async function ensureSessionVnc(
  id: string,
  opts: EnsureSessionVncOptions = {},
): Promise<EnsuredSessionVnc> {
  const registryEnv = opts.registryEnv ?? process.env;
  const recoverOpts = opts.beforeRelease === undefined ? undefined : { beforeRelease: opts.beforeRelease };
  if ((await getSession(id, registryEnv)) === undefined) {
    throw new Error(`Session not found: ${id}`);
  }
  // oxlint-disable-next-line complexity -- Legacy gate debt: pickforge/pickforge#60
  return withSessionVncLock(id, registryEnv, async () => {
    let record = await getSession(id, registryEnv);
    if (record === undefined) {
      throw new Error(`Session not found: ${id}`);
    }
    let desktop = record.desktop;
    if (desktop?.display === undefined) {
      throw new Error(`Session ${id} is not desktop-capable`);
    }
    if (record.status !== "running") {
      throw new Error(`Session ${id} is not running`);
    }
    if (desktop.vncPid !== undefined && isPidAlive(desktop.vncPid)) {
      if (desktop.vncStartTimeTicks === undefined) {
        throw new Error(
          `Refusing to reuse x11vnc (pid ${desktop.vncPid}) for ${id}: process identity is unavailable`,
        );
      }
      if (
        !processIdentityMatches({
          pid: desktop.vncPid,
          startTicks: desktop.vncStartTimeTicks,
        })
      ) {
        throw new Error(
          `Refusing to reuse x11vnc (pid ${desktop.vncPid}) for ${id}: process identity does not match`,
        );
      }
      if (desktop.vncViewOnly !== true) {
        // A writable VNC left running by a takeover whose owner is dead or
        // whose heartbeat lapsed is recoverable: revert it to read-only and
        // fall through to the normal ensure flow below. A *live* human lease
        // is never touched — `recovered: false` keeps the original refusal.
        const { recovered } = await recoverStaleTakeoverLocked(id, record, registryEnv, recoverOpts);
        if (!recovered) {
          throw new Error(
            `Session ${id} has an active writable VNC server; watch requires server-enforced read-only VNC`,
          );
        }
        record = await getSession(id, registryEnv);
        if (record === undefined) {
          throw new Error(`Session not found: ${id}`);
        }
        desktop = record.desktop;
        if (desktop?.display === undefined) {
          throw new Error(`Session ${id} is not desktop-capable`);
        }
      } else {
        if (desktop.vncPort === undefined) {
          throw new Error(
            `Session ${id} has an active VNC server with no port recorded`,
          );
        }
        return { pid: desktop.vncPid, port: desktop.vncPort, reused: true };
      }
    }

    const vnc = await startSessionVnc(id, registryEnv, {
      display: desktop.display,
      port: desktop.vncPort,
      env: opts.env,
      viewOnly: true,
    });
    try {
      await updateSession(
        id,
        {
          desktop: {
            ...desktop,
            vncPid: vnc.pid,
            vncStartTimeTicks: vnc.startTimeTicks,
            vncPort: vnc.port,
            vncViewOnly: true,
          },
        },
        registryEnv,
      );
    } catch (error) {
      await stopOwnedSessionVnc(id, {
        display: desktop.display,
        vncPid: vnc.pid,
        vncStartTimeTicks: vnc.startTimeTicks,
      }).catch(() => {});
      throw error;
    }
    return { pid: vnc.pid, port: vnc.port, reused: false };
  });
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Stop every app the session launched, including any that double-forked or
 * called `setsid` out of its process group. Contained processes are identified
 * by cgroup membership or by the session's containment token, never by a
 * guessed pid, so cleanup cannot reach an unrelated process.
 */
async function stopSessionContainment(
  desktop: DesktopSessionInfo | undefined,
  failures: Error[],
): Promise<boolean> {
  const containment = desktop?.containment;
  if (containment === undefined) return true;
  try {
    const result = await destroyContainmentScope(containment);
    if (!result.confirmed) {
      failures.push(
        new Error(
          `Contained apps could not be verified as gone (${result.mechanism}): ${result.reason ?? "unknown reason"}`,
        ),
      );
    }
    return result.confirmed;
  } catch (error) {
    failures.push(asError(error));
    return false;
  }
}

/** Stop the session's VNC server (and any replacement recorded in its lease); true when confirmed gone. */
async function stopSessionVnc(
  id: string,
  desktop: DesktopSessionInfo | undefined,
  registryEnv: EnvLike,
  failures: Error[],
): Promise<boolean> {
  try {
    await stopOwnedSessionVnc(id, desktop, registryEnv);
    return true;
  } catch (error) {
    failures.push(asError(error));
    return false;
  }
}

/** Stop the session's Xvfb group; true when it is confirmed gone. */
async function stopSessionXvfb(
  desktop: DesktopSessionInfo | undefined,
  failures: Error[],
): Promise<boolean> {
  if (desktop === undefined) return true;
  const xvfbPid = desktop.xvfbPid;
  if (xvfbPid === undefined) return true;
  const xvfbStartTimeTicks = desktop.xvfbStartTimeTicks;
  if (xvfbStartTimeTicks === undefined) {
    if (!isPidAlive(xvfbPid)) return true;
    failures.push(
      new Error(
        `Refusing to stop Xvfb (pid ${xvfbPid}): process identity is unavailable`,
      ),
    );
    return false;
  }
  try {
    const result = await stopProcessGroupVerified({
      pid: xvfbPid,
      startTicks: xvfbStartTimeTicks,
    });
    if (result.outcome === "terminated" || result.outcome === "already-dead") {
      const release = inspectDisplayRelease(desktop.display, {
        pid: xvfbPid,
        startTicks: xvfbStartTimeTicks,
      });
      if (release.released) return true;
      failures.push(
        new Error(
          `Xvfb display ${desktop.display} is still owned by pid ${xvfbPid}`,
        ),
      );
      return false;
    }
    failures.push(
      new Error(
        `Xvfb process group (pid ${xvfbPid}) could not be verified as gone`,
      ),
    );
  } catch (error) {
    failures.push(asError(error));
  }
  return false;
}

/**
 * Delete the session runtime directory, but only once every process that could
 * still be writing into it (contained apps, x11vnc and Xvfb) is confirmed gone.
 */
async function removeSessionRuntime(
  id: string,
  registryEnv: EnvLike,
  desktop: DesktopSessionInfo | undefined,
  processesGone: boolean,
  failures: Error[],
): Promise<void> {
  const runtimeDir = desktop?.runtimeDir;
  if (runtimeDir === undefined) return;
  if (!processesGone) {
    failures.push(
      new Error(
        `Refusing to delete the runtime directory for ${id}: session processes are not confirmed gone`,
      ),
    );
    return;
  }
  const removal = await removeDesktopRuntimeDir(
    desktopSessionLogDir(id, registryEnv),
    runtimeDir,
  );
  if (!removal.removed) {
    failures.push(
      removal.error ??
        new Error(`Could not remove the runtime directory for ${id}`),
    );
  }
}

export interface DesktopSessionIsolation {
  homePolicy?: "private" | "inherit";
  runtime: DesktopRuntimeLayout;
  /** Absent for sessions created before containment existed (#85). */
  containment?: ContainmentScope;
}

/**
 * The isolation to apply to anything launched into an existing session: the
 * session's own runtime directory (created if missing, e.g. for a session that
 * predates it) and its containment scope. The runtime layout is derived from
 * the session directory rather than read back from the record, so a tampered
 * record cannot redirect a launch's `XDG_RUNTIME_DIR` outside the session.
 */
export async function ensureDesktopSessionIsolation(
  id: string,
  registryEnv: EnvLike = process.env,
): Promise<DesktopSessionIsolation> {
  const record = await getSession(id, registryEnv);
  if (record === undefined) {
    throw new Error(`Desktop session not found: ${id}`);
  }
  // Browser sessions have their own ephemeral profile policy. New auxiliary
  // desktop processes still get a private home without relabeling that profile.
  const homePolicy = record.type === "browser" ? "private" : desktopHomePolicy(record.desktop);
  if (homePolicy !== "private" && homePolicy !== "inherit") {
    throw new Error(`Session ${id} has ${homePolicy} home policy; recreate it before starting managed processes`);
  }
  if (homePolicy === "inherit") {
    const lease = await checkHumanLeaseBusy(id, registryEnv);
    if (lease !== undefined) throw new HumanControlActiveError(lease);
  }
  const runtime = desktopRuntimeLayout(
    desktopSessionLogDir(id, registryEnv),
  );
  await createDesktopRuntimeDir(runtime);
  const containment = record.desktop?.containment;
  return containment === undefined
    ? { runtime, homePolicy }
    : { runtime, homePolicy, containment: ensureContainmentScope(containment) };
}

export async function teardownDesktopSession(
  id: string,
  registryEnv: EnvLike,
  finalize: LocalSessionTeardownFinalizer,
  options: SessionTeardownOptions = {},
): Promise<void> {
  if ((await getSession(id, registryEnv)) === undefined) {
    throw new Error(`Desktop session not found: ${id}`);
  }
  await withSessionVncLock(id, registryEnv, async () => {
    try {
      await stopSessionAgentInput(id, registryEnv, options.inputDrainTimeoutMs, options.signal);
      const record = await getSession(id, registryEnv);
      if (record === undefined) {
        throw new Error(`Desktop session not found: ${id}`);
      }
      options.signal?.throwIfAborted();
      const desktop = record.desktop;
      const failures: Error[] = [];
      // Apps first: they are clients of the display, and killing the display out
      // from under them would leave the escape this cleanup exists to catch.
      const containedGone = await stopSessionContainment(desktop, failures);
      failures.push(...await stopSessionViewer(id, desktop, registryEnv));
      const vncGone = await stopSessionVnc(id, desktop, registryEnv, failures);
      const xvfbGone = await stopSessionXvfb(desktop, failures);
      await removeSessionRuntime(
        id,
        registryEnv,
        desktop,
        containedGone && vncGone && xvfbGone,
        failures,
      );

      if (failures.length > 0) {
        await updateSession(
          id,
          {
            status: "error",
            meta: {
              ...record.meta,
              [REAPER_CLEANUP_PENDING_META_KEY]: true,
            },
          },
          registryEnv,
        ).catch(() => {});
        throw new AggregateError(
          failures,
          `Failed to stop ${failures.length} process(es) of desktop session ${id}: ` +
            failures.map((failure) => failure.message).join("; "),
        );
      }
      try {
        await retainSessionLogs(record, registryEnv);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to retain logs of session ${record.id}: ${message}`, { cause: error });
      }
      await finalize();
    } catch (error) {
      await markSessionCleanupPendingIfInputClosed(id, registryEnv).catch(() => {});
      throw error;
    }
  }, options);
}

export async function destroyDesktopSession(
  id: string,
  registryEnv: EnvLike = process.env,
  options: SessionTeardownOptions = {},
): Promise<void> {
  await teardownDesktopSession(
    id,
    registryEnv,
    () => destroySessionRecord(id, registryEnv),
    { ...options, inputDrainTimeoutMs: options.inputDrainTimeoutMs ?? SESSION_DESTROY_DRAIN_TIMEOUT_MS },
  );
}

export async function getDesktopSessionStatus(
  id: string,
  registryEnv: EnvLike = process.env,
): Promise<DesktopSessionStatus> {
  const record = await getSession(id, registryEnv);
  if (record === undefined) {
    throw new Error(`Desktop session not found: ${id}`);
  }
  const desktop = record.desktop;
  return {
    record,
    homePolicy: record.type === "browser" ? undefined : desktopHomePolicy(desktop),
    xvfbAlive:
      desktop?.xvfbPid !== undefined &&
      (desktop.xvfbStartTimeTicks === undefined
        ? isPidAlive(desktop.xvfbPid)
        : processIdentityMatches({
            pid: desktop.xvfbPid,
            startTicks: desktop.xvfbStartTimeTicks,
          })),
    vncAlive:
      desktop?.vncPid !== undefined &&
      desktop.vncStartTimeTicks !== undefined &&
      processIdentityMatches({
        pid: desktop.vncPid,
        startTicks: desktop.vncStartTimeTicks,
      }),
    displayAlive: desktop !== undefined && isDisplayAlive(desktop.display),
  };
}
