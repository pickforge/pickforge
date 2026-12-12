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
  readHumanLease,
  releaseHumanLease,
  renewHumanLease,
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
  startSessionVnc,
  stopOwnedSessionVnc,
  withSessionVncLock,
} from "./session.js";
import type { VncHandle } from "./vnc.js";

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
   * Runs after the lease is acquired and before the person gets input. A
   * throw releases the lease and is rethrown.
   */
  afterLease?(lease: HeldLeaseRef): Promise<unknown>;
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
): Promise<{ recovered: boolean }> {
  return withSessionVncLock(id, registryEnv, async () => {
    const record = await getSession(id, registryEnv);
    if (record === undefined) return { recovered: false };
    return recoverStaleTakeoverLocked(id, record, registryEnv);
  });
}

async function runAfterLease(
  hook: (lease: HeldLeaseRef) => Promise<unknown>,
  held: HeldLeaseRef & { heartbeatMs: number },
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
  await releaseHumanLease(held.sessionId, held.leaseId, registryEnv).catch(() => {});
  throw failure.error;
}

async function renewHeldLease(handle: HeldLeaseRef, registryEnv: EnvLike): Promise<HumanLease> {
  const renewed = await renewHumanLease(handle.sessionId, handle.leaseId, registryEnv).catch(() => undefined);
  if (renewed !== undefined) return renewed;
  await releaseHumanLease(handle.sessionId, handle.leaseId, registryEnv).catch(() => {});
  throw new Error(`Human lease ${handle.leaseId} for session ${handle.sessionId} went stale before input could start`);
}

async function startViewerInput(handle: ViewerTakeoverHandle, afterLease: StartHumanTakeoverOptions["afterLease"],
  registryEnv: EnvLike): Promise<ViewerTakeoverHandle> {
  if (afterLease !== undefined) {
    await runAfterLease(afterLease, handle, registryEnv);
    // The hook may outlast part of the TTL before the heartbeat starts.
    handle.expiresAt = (await renewHeldLease(handle, registryEnv)).expiresAt;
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

/**
 * Acquire human control of a desktop-capable session: acquire the lease
 * (self-healing a stale predecessor once), select viewer or writable VNC
 * input, and record the transition. Throws `HumanLeaseHeldError` if
 * another live human lease already holds the session.
 */
export function startHumanTakeover(id: string, opts: StartHumanTakeoverOptions & { transport: "viewer" }): Promise<ViewerTakeoverHandle>;
export function startHumanTakeover(id: string, opts?: StartHumanTakeoverOptions & { transport?: "x11vnc" }): Promise<VncTakeoverHandle>;
export function startHumanTakeover(id: string, opts: StartHumanTakeoverOptions): Promise<HumanTakeoverHandle>;
export async function startHumanTakeover(
  id: string,
  opts: StartHumanTakeoverOptions = {},
): Promise<HumanTakeoverHandle> {
  const registryEnv = opts.registryEnv ?? process.env;
  const leaseOptions = {
    ttlMs: opts.ttlMs,
    heartbeatMs: opts.heartbeatMs,
    drainTimeoutMs: opts.drainTimeoutMs,
    inputTransport: opts.transport,
    viewerPid: opts.viewerPid,
    viewerStartTicks: opts.viewerStartTicks,
  };
  const start = async (): Promise<HumanTakeoverHandle> => {
    const { record, desktop } = await requireRunningDesktopSession(id, registryEnv);

    let lease: HumanLease;
    try {
      lease = await acquireHumanLease(id, registryEnv, leaseOptions);
    } catch (error) {
      if (!(error instanceof StaleHumanLeaseError)) throw error;
      if (opts.transport === "viewer") await recoverStaleHumanLease(id, registryEnv);
      else await recoverStaleTakeoverLocked(id, record, registryEnv);
      lease = await acquireHumanLease(id, registryEnv, leaseOptions);
    }

    if (opts.transport === "viewer") {
      return startViewerInput(viewerHandle(id, desktop.display, record.projectDir, lease), opts.afterLease, registryEnv);
    }

    if (opts.afterLease !== undefined) {
      await runAfterLease(opts.afterLease, { sessionId: id, leaseId: lease.leaseId, heartbeatMs: lease.heartbeatMs }, registryEnv);
    }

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
      });
    } catch (error) {
      await releaseHumanLease(id, lease.leaseId, registryEnv).catch(() => {});
      throw error;
    }

    try {
      // Persist the writable VNC identity in the lease BEFORE updating the
      // session record so a crash in between still lets recovery identify and
      // stop the takeover's VNC server without mistaking it for `--vnc-control` (#371).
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
      await stopOwnedSessionVnc(id, {
        ...desktop,
        vncPid: vnc.pid,
        vncStartTimeTicks: vnc.startTimeTicks,
      }).catch(() => {});
      await releaseHumanLease(id, lease.leaseId, registryEnv).catch(() => {});
      throw error;
    }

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
   * Runs on every end reason after input stops and before the lease is
   * released, while the lease is still this handle's. A throw still
   * releases the lease and is rethrown afterwards.
   */
  beforeRelease?(handle: HumanTakeoverHandle): Promise<unknown>;
}

export interface EndHumanTakeoverResult {
  screenshotPath?: string;
  reason: TakeoverEndReason;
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

/** Release the lease, then surface a beforeRelease failure. */
async function releaseLeaseAfterHook(handle: HumanTakeoverHandle, registryEnv: EnvLike,
  hookFailure: { error: unknown } | undefined): Promise<void> {
  await releaseHumanLease(handle.sessionId, handle.leaseId, registryEnv).catch(() => {});
  if (hookFailure !== undefined) throw hookFailure.error;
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

    if (handle.transport === "viewer") {
      const lease = await readHumanLease(handle.sessionId, registryEnv);
      if (lease?.leaseId !== handle.leaseId) return { reason: opts.reason };
      await releaseViewerInput(handle, desktop, opts.env);
    } else if (desktop !== undefined && desktop.vncPid === handle.vncPid) {
      await stopOwnedSessionVnc(handle.sessionId, desktop).catch(() => {});
      try {
        const readOnly = await startSessionVnc(handle.sessionId, registryEnv, {
          humanLeaseId: handle.leaseId,
          display: handle.display,
          port: handle.vncPort,
          env: opts.env,
          viewOnly: true,
        });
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
      } catch {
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
      }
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

    await releaseLeaseAfterHook(handle, registryEnv, hookFailure);

    return { screenshotPath, reason: opts.reason };
  };
  // Viewer cleanup changes no VNC state. Teardown may hold the session lock
  // while waiting for this host to stop, so native cleanup must not retake it.
  return handle.transport === "viewer" ? end() : withSessionVncLock(handle.sessionId, registryEnv, end);
}
