import crypto from "node:crypto";
import path from "node:path";
import {
  acquireHumanLease,
  appendAction,
  captureRunArtifact,
  beginEvidenceRun,
  isEvidenceEnabled,
  getSession,
  processIdentityMatches,
  desktopHomePolicy,
  loadConfig,
  recordTakeoverEvidence,
  recordHumanLeaseVnc,
  readHumanLease,
  releaseHumanLease,
  renewHumanLease,
  setHumanLeaseVncPending,
  updateSession,
  StaleHumanLeaseError,
  type DesktopSessionInfo,
  type EnvLike,
  type HumanLease,
  type SessionRecord,
} from "@pickforge/lab-core";
import { releaseStuckInput } from "./stuck-input.js";
import { screenshot } from "./screenshot.js";
import {
  recoverStaleTakeoverLocked,
  type RecoverStaleTakeoverOptions,
  type UnstoppedVncIdentity,
  startSessionVnc,
  stopOwnedSessionVnc,
  withSessionVncLock,
} from "./session.js";
import { VncStartError, type VncHandle } from "./vnc.js";

/**
 * Human takeover orchestration for viewer input or leased writable VNC.
 * Lease and permit storage lives in core. This module manages input cleanup,
 * VNC mode changes, recovery and evidence.
 */

export type TakeoverEndReason = "return" | "timeout" | "cancelled";

interface TakeoverHandle {
  sessionId: string;
  leaseId: string;
  display: string;
  ttlMs: number;
  heartbeatMs: number;
  /** The lease's current expiry, as of the last successful renewal. */
  expiresAt: string;
  projectDir: string;
}

interface VncTakeoverHandle extends TakeoverHandle {
  transport?: "x11vnc";
  vncPid: number;
  vncPort: number;
  vncStartTimeTicks: number;
  /** True when a read-only VNC server was already recorded before takeover started. */
  hadReadOnlyVnc?: boolean;
}

interface ViewerTakeoverHandle extends TakeoverHandle {
  transport: "viewer";
  vncPid?: never;
  vncPort?: never;
  vncStartTimeTicks?: never;
}

export type HumanTakeoverHandle = VncTakeoverHandle | ViewerTakeoverHandle;

/** The lease a takeover hook runs under. */
export interface HeldLeaseRef {
  sessionId: string;
  leaseId: string;
}

/** Lease and optional unrecorded VNC identity handed to watchdog recovery on rollback failure (#369). */
export interface RollbackFailureRef extends HeldLeaseRef {
  heartbeatMs: number;
  unstoppedVnc?: UnstoppedVncIdentity;
}

export interface StartHumanTakeoverOptions {
  transport?: "x11vnc" | "viewer";
  viewerPid?: number;
  viewerStartTicks?: number;
  registryEnv?: EnvLike;
  env?: EnvLike;
  ttlMs?: number;
  heartbeatMs?: number;
  drainTimeoutMs?: number;
  /**
   * Called immediately after the takeover lease is acquired, before `afterLease`
   * or writable VNC startup, so callers can arm an independent crash-recovery
   * watchdog across the entire startup window (#369).
   */
  onLeaseAcquired?: (lease: HeldLeaseRef & { heartbeatMs: number }) => void;
  /**
   * Runs after the lease is acquired and before the person gets input. A
   * throw releases the lease and is rethrown.
   */
  afterLease?(lease: HeldLeaseRef): Promise<unknown>;
  /**
   * Runs after verified shutdown of a stale lease being reclaimed before
   * starting this takeover, and before clearing that stale lease (#369).
   */
  beforeStaleRelease?: (sessionId: string) => Promise<void>;
  /**
   * Runs during startup rollback if VNC setup fails after `afterLease` ran.
   * When it succeeds, the lease is released; when it throws, the lease stays
   * on disk and `onRollbackFailed` is called so watchdog recovery can retry (#369).
   */
  rollbackAfterLease?: (lease: HeldLeaseRef) => Promise<unknown>;
  /** Called when rollback cannot cleanly release the lease so the caller can arm watchdog recovery (#369). */
  onRollbackFailed?: (lease: RollbackFailureRef) => void;
}

async function requireRunningDesktopSession(
  id: string,
  registryEnv: EnvLike,
): Promise<{ record: SessionRecord; desktop: DesktopSessionInfo }> {
  const record = await getSession(id, registryEnv);
  if (record === undefined) {
    throw new Error(`Session not found: ${id}`);
  }
  if (record.desktop === undefined) {
    throw new Error(`Session ${id} is not desktop-capable`);
  }
  if (record.status !== "running") {
    throw new Error(`Session ${id} is not running`);
  }
  const policy = record.type === "browser" ? "private" : desktopHomePolicy(record.desktop);
  if (policy !== "private" && policy !== "inherit") {
    throw new Error(`Human takeover requires a known home policy; recreate ${id}`);
  }
  return { record, desktop: record.desktop };
}

async function evidenceEnabledForProject(
  projectDir: string,
  env: EnvLike | undefined,
): Promise<boolean> {
  try {
    return isEvidenceEnabled(await loadConfig(projectDir, env));
  } catch {
    return false;
  }
}

/**
 * Public entry point for stale-lease recovery outside an already-locked VNC
 * operation (e.g. `pickforge-lab takeover status`, or a standalone health check).
 */
export async function recoverStaleHumanLease(
  id: string,
  registryEnv: EnvLike = process.env,
  opts?: RecoverStaleTakeoverOptions,
): Promise<{ recovered: boolean }> {
  return withSessionVncLock(id, registryEnv, async () => {
    const record = await getSession(id, registryEnv);
    if (record === undefined) return { recovered: false };
    return recoverStaleTakeoverLocked(id, record, registryEnv, opts);
  });
}

async function runAfterLease(
  hook: (lease: HeldLeaseRef) => Promise<unknown>,
  held: HeldLeaseRef & { heartbeatMs: number },
  opts: StartHumanTakeoverOptions,
  registryEnv: EnvLike,
): Promise<void> {
  // The heartbeat starts only after the takeover starts, so renew while the hook runs.
  const renewal = setInterval(() => {
    void renewHumanLease(held.sessionId, held.leaseId, registryEnv).catch(() => {});
  }, held.heartbeatMs);
  // Calling inside then() turns a synchronous throw into a rejection.
  const failure = await Promise.resolve()
    .then(() => hook({ sessionId: held.sessionId, leaseId: held.leaseId }))
    .then(() => undefined, (error: unknown) => ({ error }))
    .finally(() => clearInterval(renewal));
  if (failure === undefined) return;
  await rollbackStartedTakeoverLease(held.sessionId, held, opts, registryEnv);
  throw failure.error;
}

async function renewHeldLease(
  handle: HeldLeaseRef & { heartbeatMs: number },
  opts: StartHumanTakeoverOptions,
  registryEnv: EnvLike,
): Promise<HumanLease> {
  const renewed = await renewHumanLease(handle.sessionId, handle.leaseId, registryEnv).catch(() => undefined);
  if (renewed !== undefined) return renewed;
  await rollbackStartedTakeoverLease(handle.sessionId, handle, opts, registryEnv);
  throw new Error(`Human lease ${handle.leaseId} for session ${handle.sessionId} went stale before input could start`);
}

async function startViewerInput(
  handle: ViewerTakeoverHandle,
  opts: StartHumanTakeoverOptions,
  registryEnv: EnvLike,
): Promise<ViewerTakeoverHandle> {
  if (opts.afterLease !== undefined) {
    await runAfterLease(opts.afterLease, handle, opts, registryEnv);
    // The hook may outlast part of the TTL before the heartbeat starts.
    handle.expiresAt = (await renewHeldLease(handle, opts, registryEnv)).expiresAt;
  }
  await recordTakeoverEvidence(handle.projectDir, handle.sessionId, "takeover_start", { env: registryEnv });
  return handle;
}

function viewerHandle(sessionId: string, display: string, projectDir: string, lease: HumanLease): ViewerTakeoverHandle {
  return {
    transport: "viewer", sessionId, display, projectDir,
    leaseId: lease.leaseId, ttlMs: lease.ttlMs,
    heartbeatMs: lease.heartbeatMs, expiresAt: lease.expiresAt,
  };
}

function hasLiveReadOnlyVnc(desktop: DesktopSessionInfo): boolean {
  return (
    desktop.vncPid !== undefined &&
    desktop.vncViewOnly === true &&
    desktop.vncStartTimeTicks !== undefined &&
    processIdentityMatches({ pid: desktop.vncPid, startTicks: desktop.vncStartTimeTicks })
  );
}

/**
 * Acquire human control of a desktop-capable session: acquire the lease
 * (self-healing a stale predecessor once), select viewer or writable VNC
 * input, and record the transition. Throws `HumanLeaseHeldError` if
 * another live human lease already holds the session.
 */
async function acquireTakeoverLease(
  id: string,
  record: SessionRecord,
  registryEnv: EnvLike,
  opts: StartHumanTakeoverOptions,
): Promise<HumanLease> {
  const leaseOptions = {
    ttlMs: opts.ttlMs,
    heartbeatMs: opts.heartbeatMs,
    drainTimeoutMs: opts.drainTimeoutMs,
    inputTransport: opts.transport,
    viewerPid: opts.viewerPid,
    viewerStartTicks: opts.viewerStartTicks,
  };
  const recoverOpts = opts.beforeStaleRelease === undefined
    ? undefined
    : { beforeRelease: opts.beforeStaleRelease };
  try {
    return await acquireHumanLease(id, registryEnv, leaseOptions);
  } catch (error) {
    if (!(error instanceof StaleHumanLeaseError)) throw error;
    if (opts.transport === "viewer") await recoverStaleHumanLease(id, registryEnv, recoverOpts);
    else await recoverStaleTakeoverLocked(id, record, registryEnv, recoverOpts);
    return acquireHumanLease(id, registryEnv, leaseOptions);
  }
}

async function rollbackStartedTakeoverLease(
  id: string,
  lease: Pick<HumanLease, "leaseId" | "heartbeatMs">,
  opts: StartHumanTakeoverOptions,
  registryEnv: EnvLike,
): Promise<void> {
  if (opts.rollbackAfterLease !== undefined) {
    try {
      await opts.rollbackAfterLease({ sessionId: id, leaseId: lease.leaseId });
    } catch {
      opts.onRollbackFailed?.({ sessionId: id, leaseId: lease.leaseId, heartbeatMs: lease.heartbeatMs });
      return;
    }
  }
  await releaseHumanLease(id, lease.leaseId, registryEnv).catch(() => {});
}

async function persistUnstoppedWritableVnc(
  id: string,
  lease: Pick<HumanLease, "leaseId" | "heartbeatMs">,
  vnc: UnstoppedVncIdentity,
  opts: StartHumanTakeoverOptions,
  registryEnv: EnvLike,
  alreadyRecorded: boolean,
): Promise<void> {
  const recorded = alreadyRecorded
    ? true
    : (await recordHumanLeaseVnc(id, lease.leaseId, vnc, registryEnv).catch(() => undefined)) !== undefined;
  if (!recorded) {
    // Only mark vncPending after an unconfirmed partial shutdown whose PID could
    // not be recorded on disk, so unrelated processes will not clear the lease
    // before the armed watchdog finishes stopping `unstoppedVnc` (#369).
    await setHumanLeaseVncPending(id, lease.leaseId, true, registryEnv).catch(() => undefined);
  }
  opts.onRollbackFailed?.({
    sessionId: id,
    leaseId: lease.leaseId,
    heartbeatMs: lease.heartbeatMs,
    ...(recorded ? {} : { unstoppedVnc: vnc }),
  });
}

interface WritableVncStartupContext {
  id: string;
  desktop: DesktopSessionInfo;
  lease: HumanLease;
  opts: StartHumanTakeoverOptions;
  registryEnv: EnvLike;
  leaseRecordedVnc: boolean;
}

async function rollbackPartialVncStart(
  ctx: WritableVncStartupContext,
  error: unknown,
): Promise<void> {
  const { id, desktop, lease, opts, registryEnv, leaseRecordedVnc } = ctx;
  if (error instanceof VncStartError && error.partial !== undefined && !error.partial.cleanupConfirmed) {
    const partial = error.partial;
    try {
      await stopOwnedSessionVnc(id, {
        ...desktop,
        vncPid: partial.pid,
        vncStartTimeTicks: partial.startTimeTicks,
      });
    } catch {
      await persistUnstoppedWritableVnc(
        id,
        lease,
        { vncPid: partial.pid, vncStartTimeTicks: partial.startTimeTicks, vncPort: partial.port },
        opts,
        registryEnv,
        leaseRecordedVnc,
      );
      return;
    }
  }
  await rollbackStartedTakeoverLease(id, lease, opts, registryEnv);
}

async function persistStartedWritableVnc(
  ctx: WritableVncStartupContext,
  vnc: VncHandle,
): Promise<void> {
  const { id, desktop, lease, opts, registryEnv } = ctx;
  let leaseRecordedVnc = ctx.leaseRecordedVnc;
  try {
    // Renew the lease (and confirm the writable VNC identity) BEFORE updating
    // the session record so a crash in between still lets recovery identify and
    // stop the takeover's VNC server without mistaking it for `--vnc-control` (#371, #369).
    const patched = await renewHumanLease(id, lease.leaseId, registryEnv, {
      vncPid: vnc.pid,
      vncStartTimeTicks: vnc.startTimeTicks,
      vncPort: vnc.port,
    });
    if (patched === undefined) {
      throw new Error(
        `Human lease ${lease.leaseId} for session ${id} went stale before its writable VNC could be recorded`,
      );
    }
    leaseRecordedVnc = true;
    lease.expiresAt = patched.expiresAt;
    await updateSession(
      id,
      {
        desktop: {
          ...desktop,
          vncPid: vnc.pid,
          vncStartTimeTicks: vnc.startTimeTicks,
          vncPort: vnc.port,
          vncViewOnly: false,
        },
      },
      registryEnv,
    );
  } catch (error) {
    let vncStopped = false;
    try {
      await stopOwnedSessionVnc(id, {
        ...desktop,
        vncPid: vnc.pid,
        vncStartTimeTicks: vnc.startTimeTicks,
      });
      vncStopped = true;
    } catch {
      // Leave lease on disk and arm watchdog recovery when VNC stop is unconfirmed.
    }
    if (vncStopped) {
      await rollbackStartedTakeoverLease(id, lease, opts, registryEnv);
    } else {
      await persistUnstoppedWritableVnc(
        id,
        lease,
        { vncPid: vnc.pid, vncStartTimeTicks: vnc.startTimeTicks, vncPort: vnc.port },
        opts,
        registryEnv,
        leaseRecordedVnc,
      );
    }
    throw error;
  }
}

export function startHumanTakeover(id: string, opts: StartHumanTakeoverOptions & { transport: "viewer" }): Promise<ViewerTakeoverHandle>;
export function startHumanTakeover(id: string, opts?: StartHumanTakeoverOptions & { transport?: "x11vnc" }): Promise<VncTakeoverHandle>;
export function startHumanTakeover(id: string, opts: StartHumanTakeoverOptions): Promise<HumanTakeoverHandle>;
export async function startHumanTakeover(
  id: string,
  opts: StartHumanTakeoverOptions = {},
): Promise<HumanTakeoverHandle> {
  const registryEnv = opts.registryEnv ?? process.env;
  const start = async (): Promise<HumanTakeoverHandle> => {
    const { record, desktop } = await requireRunningDesktopSession(id, registryEnv);
    const lease = await acquireTakeoverLease(id, record, registryEnv, opts);
    opts.onLeaseAcquired?.({ sessionId: id, leaseId: lease.leaseId, heartbeatMs: lease.heartbeatMs });

    if (opts.transport === "viewer") {
      return startViewerInput(viewerHandle(id, desktop.display, record.projectDir, lease), opts, registryEnv);
    }

    if (opts.afterLease !== undefined) {
      await runAfterLease(opts.afterLease, { sessionId: id, leaseId: lease.leaseId, heartbeatMs: lease.heartbeatMs }, opts, registryEnv);
    }

    // Writable VNC always launches behind the pipe-gated helper (`beforeExec`),
    // so x11vnc cannot start until `vncPid` is durably written to `human.lease.json`.
    // Leaving `vncPending` unset here ensures a SIGKILL before PID registration
    // lets the watchdog recover DevTools and clear the lease cleanly (#369).
    const hadReadOnlyVnc = hasLiveReadOnlyVnc(desktop);
    let leaseRecordedVnc = false;
    let vnc: VncHandle;
    try {
      if (desktop.vncPid !== undefined && desktop.vncViewOnly === true) {
        await stopOwnedSessionVnc(id, desktop);
      }
      vnc = await startSessionVnc(id, registryEnv, {
        humanLeaseId: lease.leaseId,
        display: desktop.display,
        port: desktop.vncPort,
        env: opts.env,
        viewOnly: false,
        beforeExec: async (gate) => {
          const recorded = await recordHumanLeaseVnc(
            id,
            lease.leaseId,
            { vncPid: gate.pid, vncStartTimeTicks: gate.startTimeTicks, vncPort: gate.port },
            registryEnv,
          );
          if (recorded === undefined) {
            throw new Error(
              `Human lease ${lease.leaseId} for session ${id} could not record writable VNC before startup`,
            );
          }
          leaseRecordedVnc = true;
        },
      });
    } catch (error) {
      await rollbackPartialVncStart({ id, desktop, lease, opts, registryEnv, leaseRecordedVnc }, error);
      throw error;
    }

    await persistStartedWritableVnc({ id, desktop, lease, opts, registryEnv, leaseRecordedVnc }, vnc);

    await recordTakeoverEvidence(record.projectDir, id, "takeover_start", {
      env: registryEnv,
    });

    return {
      sessionId: id,
      leaseId: lease.leaseId,
      display: desktop.display,
      vncPid: vnc.pid,
      vncPort: vnc.port,
      vncStartTimeTicks: vnc.startTimeTicks,
      hadReadOnlyVnc,
      ttlMs: lease.ttlMs,
      heartbeatMs: lease.heartbeatMs,
      expiresAt: lease.expiresAt,
      projectDir: record.projectDir,
    };
  };
  // Viewer startup changes no VNC state. The launcher holds this lock until
  // readiness, so native control claims its lease through core's atomic gate.
  return opts.transport === "viewer" ? start() : withSessionVncLock(id, registryEnv, start);
}

/**
 * Renew a held lease's TTL. Returns `false` (never throws) if the lease is
 * no longer ours — the caller must then end the takeover with reason
 * `"timeout"` rather than keep driving a writable VNC past its lease.
 */
/**
 * Renew a held lease's TTL. Returns the renewed lease (so callers can read
 * its fresh `expiresAt` and reschedule their own hard-deadline backstop), or
 * `undefined` if the lease was no longer renewable — already stale (TTL
 * elapsed without a timely renewal: `renewHumanLease` itself refuses to
 * resurrect a stale lease, see pickforge/pickforge#21 P0-B) or held by someone
 * else. The caller must treat `undefined` as "the lease is gone" and end the
 * takeover immediately, not merely stop trying to renew.
 */
export async function renewHumanTakeover(
  handle: HumanTakeoverHandle,
  registryEnv: EnvLike = process.env,
): Promise<HumanLease | undefined> {
  return renewHumanLease(handle.sessionId, handle.leaseId, registryEnv).catch(() => undefined);
}

export interface EndHumanTakeoverOptions {
  registryEnv?: EnvLike;
  env?: EnvLike;
  reason: TakeoverEndReason;
  /**
   * Whether to restart VNC in read-only mode after stopping writable VNC.
   * Defaults to `true`. Set to `false` when control started VNC solely for a
   * failed viewer launch and no read-only server existed before.
   */
  restoreReadOnlyVnc?: boolean;
  /**
   * Runs on every end reason after input stops and before the lease is
   * released, while the lease is still this handle's. A throw still
   * releases the lease and is rethrown afterwards unless
   * `keepLeaseOnHookFailure` is true.
   */
  beforeRelease?(handle: HumanTakeoverHandle): Promise<unknown>;
  /**
   * When true and `beforeRelease` throws, keep the lease on disk instead of
   * releasing it so the crash-recovery watchdog retries restoration once the
   * lease expires (#369).
   */
  keepLeaseOnHookFailure?: boolean;
}

export type TakeoverVncState = "stopped" | "read-only";

export interface EndHumanTakeoverResult {
  screenshotPath?: string;
  reason: TakeoverEndReason;
  /** True when teardown stopped writable VNC without starting a read-only server. */
  vncStopped?: boolean;
  /** Actual post-teardown state of the session VNC server. */
  vncState?: TakeoverVncState;
}

async function releaseViewerInput(handle: HumanTakeoverHandle, desktop: DesktopSessionInfo | undefined, env?: EnvLike): Promise<void> {
  if (desktop?.xvfbPid !== undefined && desktop.xvfbStartTimeTicks !== undefined &&
      !processIdentityMatches({ pid: desktop.xvfbPid, startTicks: desktop.xvfbStartTimeTicks })) return;
  await releaseStuckInput(handle.display, env);
}

/** Run the hook only while this handle still owns the lease, and capture its failure. */
async function runBeforeRelease(handle: HumanTakeoverHandle, opts: EndHumanTakeoverOptions,
  registryEnv: EnvLike): Promise<{ error: unknown } | undefined> {
  if (opts.beforeRelease === undefined) return undefined;
  try {
    if ((await readHumanLease(handle.sessionId, registryEnv))?.leaseId !== handle.leaseId) return undefined;
    await opts.beforeRelease(handle);
    return undefined;
  } catch (error) {
    return { error };
  }
}

/** Release the lease (unless retained for watchdog retry), then surface a beforeRelease failure. */
async function releaseLeaseAfterHook(
  handle: HumanTakeoverHandle,
  registryEnv: EnvLike,
  hookFailure: { error: unknown } | undefined,
  keepLeaseOnHookFailure: boolean | undefined,
): Promise<void> {
  if (hookFailure !== undefined && keepLeaseOnHookFailure === true) {
    throw hookFailure.error;
  }
  await releaseHumanLease(handle.sessionId, handle.leaseId, registryEnv).catch(() => {});
  if (hookFailure !== undefined) throw hookFailure.error;
}

async function stopWritableVncOnly(
  handle: Extract<HumanTakeoverHandle, { transport?: "x11vnc" }>,
  desktop: DesktopSessionInfo,
  registryEnv: EnvLike,
): Promise<{ vncStopped: boolean; vncState: TakeoverVncState }> {
  // Let a stop failure propagate before the lease is released so recovery stays
  // active until the writable VNC process is confirmed gone (#369).
  await stopOwnedSessionVnc(handle.sessionId, desktop);
  const nextDesktop: DesktopSessionInfo = { ...desktop };
  delete nextDesktop.vncPid;
  delete nextDesktop.vncPort;
  delete nextDesktop.vncStartTimeTicks;
  delete nextDesktop.vncViewOnly;
  await updateSession(handle.sessionId, { desktop: nextDesktop }, registryEnv).catch(() => {});
  return { vncStopped: true, vncState: "stopped" };
}

async function restoreOrStopTakeoverVnc(
  handle: Extract<HumanTakeoverHandle, { transport?: "x11vnc" }>,
  desktop: DesktopSessionInfo,
  opts: EndHumanTakeoverOptions,
  registryEnv: EnvLike,
): Promise<{ vncStopped?: boolean; vncState: TakeoverVncState }> {
  if (opts.restoreReadOnlyVnc === false) {
    return stopWritableVncOnly(handle, desktop, registryEnv);
  }
  await stopOwnedSessionVnc(handle.sessionId, desktop);
  let readOnly: VncHandle | undefined;
  try {
    readOnly = await startSessionVnc(handle.sessionId, registryEnv, {
      humanLeaseId: handle.leaseId,
      display: handle.display,
      port: handle.vncPort,
      env: opts.env,
      viewOnly: true,
    });
    // Persist the replacement identity in the lease without extending its TTL
    // before updating the session registry, so recovery can still locate it
    // even if timeout teardown ran after the lease expired (#369).
    const recorded = await recordHumanLeaseVnc(
      handle.sessionId,
      handle.leaseId,
      {
        vncPid: readOnly.pid,
        vncStartTimeTicks: readOnly.startTimeTicks,
        vncPort: readOnly.port,
      },
      registryEnv,
    );
    if (recorded === undefined) {
      throw new Error("Could not persist replacement VNC identity in human lease");
    }
    await updateSession(
      handle.sessionId,
      {
        desktop: {
          ...desktop,
          vncPid: readOnly.pid,
          vncStartTimeTicks: readOnly.startTimeTicks,
          vncPort: readOnly.port,
          vncViewOnly: true,
        },
      },
      registryEnv,
    );
    return { vncState: "read-only" };
  } catch (error) {
    if (readOnly !== undefined) {
      // Surface a stop error if the newly started replacement could neither be
      // recorded nor stopped, so the lease/watchdog stay active for recovery (#369).
      await stopOwnedSessionVnc(handle.sessionId, {
        ...desktop,
        vncPid: readOnly.pid,
        vncStartTimeTicks: readOnly.startTimeTicks,
      });
    } else if (
      error instanceof VncStartError &&
      error.partial !== undefined &&
      !error.partial.cleanupConfirmed
    ) {
      // Failed read-only startup left an unconfirmed x11vnc process; record its
      // identity for recovery and keep the lease/watchdog active (#369).
      const recorded = await recordHumanLeaseVnc(
        handle.sessionId,
        handle.leaseId,
        {
          vncPid: error.partial.pid,
          vncStartTimeTicks: error.partial.startTimeTicks,
          vncPort: error.partial.port,
        },
        registryEnv,
      ).catch(() => undefined);
      if (recorded === undefined) {
        await stopOwnedSessionVnc(handle.sessionId, {
          ...desktop,
          vncPid: error.partial.pid,
          vncStartTimeTicks: error.partial.startTimeTicks,
        }).catch(() => {});
        throw new Error(
          `Failed to record or confirm cleanup of partial VNC process (pid ${error.partial.pid}): ${error.message}`,
          { cause: error },
        );
      }
      throw error;
    }
    await updateSession(
      handle.sessionId,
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
    return { vncState: "stopped" };
  }
}

/**
 * Release viewer input or revert VNC to read-only, capture a fresh screenshot into
 * evidence as the agent's resume state, record the transition, and release
 * the lease. Safe to call on any exit path (normal return, cancellation, or
 * a failed heartbeat). Viewer input cleanup must succeed before release.
 * Evidence remains best-effort so recording failures cannot retain control.
 */
export async function endHumanTakeover(
  handle: HumanTakeoverHandle,
  opts: EndHumanTakeoverOptions,
): Promise<EndHumanTakeoverResult> {
  const registryEnv = opts.registryEnv ?? process.env;
  const end = async (): Promise<EndHumanTakeoverResult> => {
    const record = await getSession(handle.sessionId, registryEnv);
    const desktop = record?.desktop;
    let vncOutcome: { vncStopped?: boolean; vncState: TakeoverVncState } | undefined;

    if (handle.transport === "viewer") {
      const lease = await readHumanLease(handle.sessionId, registryEnv);
      if (lease?.leaseId !== handle.leaseId) return { reason: opts.reason };
      await releaseViewerInput(handle, desktop, opts.env);
    } else if (desktop !== undefined && desktop.vncPid === handle.vncPid) {
      vncOutcome = await restoreOrStopTakeoverVnc(handle, desktop, opts, registryEnv);
    }

    const hookFailure = await runBeforeRelease(handle, opts, registryEnv);

    // The lifecycle-transition evidence entry is recorded regardless of
    // whether the fresh-state screenshot can be captured (e.g. no screenshot
    // tool on PATH) — a missing screenshot must never silently drop the
    // transition record itself.
    let screenshotPath: string | undefined;
    if (record !== undefined && (await evidenceEnabledForProject(record.projectDir, opts.env))) {
      try {
        const { run } = await beginEvidenceRun(
          record.projectDir,
          handle.sessionId,
          { slug: "computer-use" },
          opts.env,
        );
        try {
          const actionId = crypto.randomUUID();
          // Captured into private staging and published through the run
          // directory's own descriptor, so the image cannot land outside the
          // verified run even if an ancestor is swapped mid-capture.
          await captureRunArtifact(
            run,
            "screenshots",
            `${actionId}.png`,
            (outPath) =>
              screenshot({ display: handle.display, outPath, env: opts.env }).then(
                () => undefined,
              ),
          );
          screenshotPath = path.join("screenshots", `${actionId}.png`);
        } catch {
          // Best-effort: the transition is still recorded without a screenshot.
        }
        await appendAction(run, {
          actionId: crypto.randomUUID(),
          source: "takeover",
          tool: `takeover_${opts.reason}`,
          sessionId: handle.sessionId,
          startedAt: new Date().toISOString(),
          status: "ok",
          ...(screenshotPath === undefined ? {} : { artifacts: [screenshotPath] }),
        });
      } catch {
        // Evidence failure must never block releasing the lease.
      }
    }

    await releaseLeaseAfterHook(handle, registryEnv, hookFailure, opts.keepLeaseOnHookFailure);

    return {
      screenshotPath,
      reason: opts.reason,
      ...vncOutcome,
    };
  };
  // Viewer cleanup changes no VNC state. Teardown may hold the session lock
  // while waiting for this host to stop, so native cleanup must not retake it.
  return handle.transport === "viewer" ? end() : withSessionVncLock(handle.sessionId, registryEnv, end);
}
