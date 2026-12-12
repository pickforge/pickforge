import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isEvidenceEnabled, loadConfig } from "./config.js";
import { appendAction, beginEvidenceRun } from "./evidence.js";
import { ensureDir, type EnvLike } from "./paths.js";
import { DirHandle, withDirHandle } from "./dir-handle.js";
import { identityIsAlive, readProcessStartTicks } from "./proc.js";
import { getSession, REAPER_CLEANUP_PENDING_META_KEY, sessionDataDir, sessionInputClosedName, takeoverIdentityName, updateSession } from "./session.js";

/**
 * Supervised pause / human takeover (pickforge/pickforge#21).
 *
 * State machine: `agent-active -> pause-requested -> human-active(lease,
 * deadline) -> returning -> agent-active`.
 *
 * - `agent-active`: no `human.lease.json` in the session directory. Agent
 *   permits (short-lived files under `permits/`) are always granted.
 * - `pause-requested`: `acquireHumanLease` atomically links the
 *   lease file — the instant it exists, every agent permit recheck starts
 *   failing closed — then waits for permits that predate the lease to drain.
 * - `human-active`: the lease is held; the caller enables its input transport
 *   and renews the lease every `heartbeatMs` until return.
 * - `returning`: the caller stops human input and releases the lease
 *   on every exit path (normal return, cancellation, timeout).
 * - Crash recovery: a lease whose owner process died, or whose `expiresAt`
 *   elapsed without a heartbeat, is "stale" and safe to reclaim — see
 *   `isHumanLeaseStale` / `StaleHumanLeaseError` / `clearStaleHumanLease`.
 *
 * This module owns only the storage-backed lease/permit primitives (pure
 * `fs` + process-identity logic, testable without X11). VNC-mode switching
 * and screenshot/evidence orchestration live in `@pickforge/lab-desktop-linux`.
 */

export const HUMAN_LEASE_FILE = "human.lease.json";
export const AGENT_PERMITS_DIR = "permits";

/** Default time-to-live for a human lease between heartbeats (ms). */
export const HUMAN_LEASE_TTL_MS = 30_000;
/** Default interval at which an active human lease is renewed (ms). */
export const HUMAN_LEASE_HEARTBEAT_MS = 5_000;
/** Default budget to wait for pre-existing agent permits to drain (ms). */
export const HUMAN_LEASE_DRAIN_TIMEOUT_MS = 5_000;
/** Reapers and startup rollback use a short drain budget. */
const SESSION_INPUT_DRAIN_TIMEOUT_MS = 5_000;
/** Longest input action is 300 seconds. Allow another poll and cleanup margin. */
export const SESSION_DESTROY_DRAIN_TIMEOUT_MS = 305_000;
const DRAIN_POLL_MS = 25;

const SAFE_SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

function assertSafeSessionId(sessionId: string): void {
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId) || sessionId.includes("..")) {
    throw new Error(
      `Invalid session id "${sessionId}": must start with a letter or digit ` +
        `and contain only letters, digits, ".", "_", or "-"`,
    );
  }
}

type SessionDirectoryAction<T> = (
  session: DirHandle,
  permits: DirHandle | undefined,
  verify: () => Promise<void>,
  root: DirHandle,
) => Promise<T>;

function withSessionDirectory<T>(sessionId: string, env: EnvLike, create: true,
  action: SessionDirectoryAction<T>): Promise<T>;
function withSessionDirectory<T>(sessionId: string, env: EnvLike, create: false,
  action: SessionDirectoryAction<T>): Promise<T | undefined>;
async function withSessionDirectory<T>(
  sessionId: string,
  env: EnvLike,
  create: boolean,
  action: SessionDirectoryAction<T>,
): Promise<T | undefined> {
  const sessionPath = sessionDataDir(sessionId, env);
  const parentPath = path.dirname(sessionPath);
  if (create) await ensureDir(parentPath);
  else if (!fs.existsSync(parentPath)) return undefined;
  return withDirHandle(DirHandle.open(parentPath), async (parent) => {
    // Outside the replaceable session tree, shared by every process. Never
    // refresh this binding to a new inode or silently recreate bound storage.
    const marker = takeoverIdentityName(sessionId);
    const raw = await readTextIfPresent(parent.resolve(marker));
    if (!create && await parent.lstatChild(sessionId) === undefined &&
      (raw === undefined || await parent.lstatChild(sessionInputClosedName(sessionId)) !== undefined)) return undefined;
    // A caller that read the record before teardown and resumes after prune
    // retired the markers must not rebuild storage that nothing prunes.
    if (create && raw === undefined && await getSession(sessionId, env) === undefined) {
      throw new Error(`Session ${sessionId} not found; input is unavailable`);
    }
    return withDirHandle(
      create && raw === undefined ? parent.ensureChildDir(sessionId, 0o700) : parent.openChild(sessionId),
      (session) => withCoordinationIdentity(parent, session, marker, raw, create, action),
    );
  });
}

async function publishCoordinationIdentity(parent: DirHandle, marker: string, raw: string): Promise<void> {
  const tmp = `.takeover-identity-${crypto.randomUUID()}`;
  await parent.writeFileAtomic(tmp, raw);
  try {
    // Publish complete bytes at most once, using the existing storage primitive.
    await parent.linkChild(tmp, marker).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  } finally {
    await parent.unlinkChild(tmp);
  }
}

async function assertDirectoryIdentity(parent: DirHandle, name: string, dir: DirHandle): Promise<void> {
  const current = await parent.lstatChild(name);
  if (!current?.isDirectory() || current.dev !== dir.stat.dev || current.ino !== dir.stat.ino) {
    throw new Error(`Takeover coordination directory was replaced: ${parent.dir}/${name}`);
  }
}

async function withCoordinationIdentity<T>(
  parent: DirHandle, session: DirHandle, marker: string, raw: string | undefined,
  create: boolean, action: SessionDirectoryAction<T>,
): Promise<T> {
  const permits = create && raw === undefined
    ? await session.ensureChildDir(AGENT_PERMITS_DIR, 0o700)
    : await session.lstatChild(AGENT_PERMITS_DIR) === undefined
      ? undefined : await session.openChild(AGENT_PERMITS_DIR);
  try {
    const expected = JSON.stringify([
      session.stat.dev, session.stat.ino,
      permits === undefined ? null : [permits.stat.dev, permits.stat.ino],
    ]);
    if (create && raw === undefined) await publishCoordinationIdentity(parent, marker, expected);
    const retained = !create && permits === undefined && (await session.lstatChild("stopped.json"))?.isFile() === true;
    const verify = async () => {
      await assertDirectoryIdentity(parent, path.basename(session.dir), session);
      if (permits !== undefined) await assertDirectoryIdentity(session, AGENT_PERMITS_DIR, permits);
      const current = await readTextIfPresent(parent.resolve(marker));
      if ((create || raw !== undefined) && !coordinationIdentityMatches(current, expected, retained)) {
        throw new Error(`Takeover coordination identity changed: ${session.dir}`);
      }
    };
    await verify();
    return await action(session, permits, verify, parent);
  } finally {
    await permits?.close();
  }
}

function coordinationIdentityMatches(raw: string | undefined, expected: string, retained: boolean): boolean {
  if (raw === expected) return true;
  if (!retained || raw === undefined) return false;
  try {
    const stored = JSON.parse(raw);
    const current = JSON.parse(expected);
    return Array.isArray(stored) && stored[0] === current[0] && stored[1] === current[1];
  } catch {
    return false;
  }
}

async function readVerifiedLease(dir: DirHandle, verify: () => Promise<void>): Promise<string | undefined> {
  const raw = await readTextIfPresent(dir.resolve(HUMAN_LEASE_FILE));
  await verify();
  return raw;
}

// This map owns release descriptors only. The on-disk binding above, not this
// process-local map, enforces the shared lease/permit coordination identity.
const permitDirectories = new WeakMap<AgentPermit, { dir: DirHandle; name: string; raw: string }>();

/** Atomically-published record of who holds human control of a session. */
export interface HumanLease {
  leaseId: string;
  sessionId: string;
  ownerPid: number;
  ownerStartTicks?: number;
  createdAt: string;
  /** Renewed every `heartbeatMs` while control is held; past this, stale. */
  expiresAt: string;
  ttlMs: number;
  heartbeatMs: number;
  inputTransport?: "x11vnc" | "viewer";
  viewerPid?: number;
  viewerStartTicks?: number;
  /** Writable VNC server metadata, patched in once VNC has switched mode. */
  vncPid?: number;
  vncStartTimeTicks?: number;
  vncPort?: number;
  /**
   * True when this file is a short-lived atomic replacement guard rather than
   * active human control (#371). Older hosts still see the exclusive lease file
   * and cannot take control mid-shutdown, while agent permits are left alone.
   */
  reservationOnly?: boolean;
  /**
   * True while a writable x11vnc startup is in progress and has not yet
   * recorded its confirmed `vncPid` or confirmed shutdown (#369).
   */
  vncPending?: boolean;
  /**
   * True when the owner serializes heartbeat renewals through the session lease
   * coordination lock (`withHumanLeaseCoordLock`) and publishes `vncPid` into
   * the lease before updating the desktop record (#371).
   */
  coordinatedRenewal?: boolean;
}

/** A short-lived marker an agent action holds while it may deliver input. */
export interface AgentPermit {
  permitId: string;
  sessionId: string;
  ownerPid: number;
  ownerStartTicks?: number;
  createdAt: string;
  path: string;
}

/** Thrown when an agent action is refused because human control is active. */
export class HumanControlActiveError extends Error {
  readonly code = "human_control_active";
  readonly lease: HumanLease;
  constructor(lease: HumanLease) {
    super(
      "Pickforge: human control is active " +
        `(lease ${lease.leaseId}, held since ${lease.createdAt}); ` +
        "agent input is paused until control returns",
    );
    this.name = "HumanControlActiveError";
    this.lease = lease;
  }
}

/** A permit acquisition or recheck failed before the agent action started. */
export class AgentPermitUnavailableError extends Error {
  readonly code = "agent_permit_unavailable";
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Agent permit is unavailable", { cause });
    this.name = "AgentPermitUnavailableError";
  }
}

function agentPermitError(error: unknown): Error {
  return error instanceof HumanControlActiveError ? error : new AgentPermitUnavailableError(error);
}

/** Thrown when acquiring a human lease finds another *live* owner. */
export class HumanLeaseHeldError extends Error {
  readonly code = "human_lease_held";
  readonly lease: HumanLease;
  constructor(lease: HumanLease) {
    super(
      `Session ${lease.sessionId} is already under human control ` +
        `(lease ${lease.leaseId}, owner pid ${lease.ownerPid}, ` +
        `held since ${lease.createdAt})`,
    );
    this.name = "HumanLeaseHeldError";
    this.lease = lease;
  }
}

/** Thrown when a competing lease disappears between EEXIST and inspection; safe to retry. */
export class HumanLeaseContentionError extends Error {
  readonly code = "human_lease_contention";
  constructor(sessionId: string) {
    super(`Transient contention acquiring the human lease for session ${sessionId}; retry`);
    this.name = "HumanLeaseContentionError";
  }
}

/**
 * Thrown when acquiring a human lease finds an existing lease file whose
 * owner is dead or whose TTL has elapsed. Callers that can also manage the
 * writable VNC side (desktop-linux) should stop any recorded VNC process,
 * clear the stale file with `clearStaleHumanLease`, then retry.
 */
export class StaleHumanLeaseError extends Error {
  readonly code = "stale_human_lease";
  readonly raw: string;
  readonly lease?: HumanLease;
  constructor(raw: string, lease?: HumanLease) {
    super(
      lease === undefined
        ? "A stale, unreadable human lease file is blocking acquisition"
        : `Stale human lease ${lease.leaseId} (owner pid ${lease.ownerPid}, ` +
            `expired ${lease.expiresAt}) is blocking acquisition`,
    );
    this.name = "StaleHumanLeaseError";
    this.raw = raw;
    this.lease = lease;
  }
}

/** Thrown when in-flight agent permits do not drain before the deadline. */
export class HumanLeaseDrainTimeoutError extends Error {
  readonly code = "human_lease_drain_timeout";
  readonly pendingPermitIds: string[];
  constructor(pendingPermitIds: string[]) {
    super(
      `Timed out waiting for ${pendingPermitIds.length} in-flight agent ` +
        "action(s) to finish before granting human control",
    );
    this.name = "HumanLeaseDrainTimeoutError";
    this.pendingPermitIds = pendingPermitIds;
  }
}

async function readTextIfPresent(target: string): Promise<string | undefined> {
  try {
    const file = await fs.promises.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function unlinkIfPresent(target: string): Promise<boolean> {
  try {
    await fs.promises.unlink(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function unlinkIfMatches(target: string, expected: string): Promise<boolean> {
  const current = await readTextIfPresent(target);
  if (current === undefined || current !== expected) return false;
  return unlinkIfPresent(target);
}

type TransportMetadata = Pick<HumanLease, "inputTransport" | "viewerPid" | "viewerStartTicks">;

function validOptionalIdentityNumber(value: unknown, minimum: number): boolean {
  if (value === undefined) return true;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function validTransportMetadata(c: Record<string, unknown>): c is Record<string, unknown> & TransportMetadata {
  if (c.inputTransport !== undefined && c.inputTransport !== "x11vnc" && c.inputTransport !== "viewer") return false;
  return validOptionalIdentityNumber(c.viewerPid, 1) && validOptionalIdentityNumber(c.viewerStartTicks, 0);
}

function optionalLeaseMetadata(c: Record<string, unknown> & TransportMetadata): Partial<HumanLease> {
  const lease: Partial<HumanLease> = {};
  if (c.inputTransport !== undefined) lease.inputTransport = c.inputTransport;
  if (c.viewerPid !== undefined) lease.viewerPid = c.viewerPid;
  if (c.viewerStartTicks !== undefined) lease.viewerStartTicks = c.viewerStartTicks;
  if (typeof c.ownerStartTicks === "number") lease.ownerStartTicks = c.ownerStartTicks;
  if (typeof c.vncPid === "number") lease.vncPid = c.vncPid;
  if (typeof c.vncStartTimeTicks === "number") lease.vncStartTimeTicks = c.vncStartTimeTicks;
  if (typeof c.vncPort === "number") lease.vncPort = c.vncPort;
  if (c.reservationOnly === true) lease.reservationOnly = true;
  if (c.vncPending === true) lease.vncPending = true;
  if (c.coordinatedRenewal === true) lease.coordinatedRenewal = true;
  return lease;
}

function parseHumanLease(raw: string): HumanLease | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const c = parsed as Record<string, unknown>;
  if (
    typeof c.leaseId !== "string" ||
    typeof c.sessionId !== "string" ||
    typeof c.ownerPid !== "number" ||
    typeof c.createdAt !== "string" ||
    typeof c.expiresAt !== "string" ||
    typeof c.ttlMs !== "number" ||
    typeof c.heartbeatMs !== "number"
  ) {
    return undefined;
  }
  if (!validTransportMetadata(c)) return undefined;
  const lease: HumanLease = {
    leaseId: c.leaseId,
    sessionId: c.sessionId,
    ownerPid: c.ownerPid,
    createdAt: c.createdAt,
    expiresAt: c.expiresAt,
    ttlMs: c.ttlMs,
    heartbeatMs: c.heartbeatMs,
    ...optionalLeaseMetadata(c),
  };

  return lease;
}

function parseAgentPermitRecord(
  raw: string,
): Omit<AgentPermit, "path"> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const c = parsed as Record<string, unknown>;
  if (
    typeof c.permitId !== "string" ||
    typeof c.sessionId !== "string" ||
    typeof c.ownerPid !== "number" ||
    typeof c.createdAt !== "string"
  ) {
    return undefined;
  }
  const record: Omit<AgentPermit, "path"> = {
    permitId: c.permitId,
    sessionId: c.sessionId,
    ownerPid: c.ownerPid,
    createdAt: c.createdAt,
  };
  if (typeof c.ownerStartTicks === "number") record.ownerStartTicks = c.ownerStartTicks;
  return record;
}

/** Read a session's human lease, or `undefined` if absent/unparseable. */
export async function readHumanLease(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<HumanLease | undefined> {
  assertSafeSessionId(sessionId);
  const raw = await withSessionDirectory(sessionId, env, false,
    (dir, _permits, verify) => readVerifiedLease(dir, verify));
  return raw === undefined ? undefined : parseHumanLease(raw);
}

/** A lease read together with its exact on-disk bytes. */
export interface HumanLeaseSnapshot {
  raw: string;
  /** `undefined` when the raw content does not parse as a lease (corrupt). */
  lease?: HumanLease;
}

/**
 * Read a session's human lease together with its exact raw bytes, for
 * callers that need to compare-and-delete on precisely what they observed
 * (recovery's re-check-immediately-before-acting protocol) rather than only
 * on `leaseId`, which does not change across a renewal and so cannot by
 * itself detect "this lease was renewed since I last looked." Returns
 * `undefined` only when no lease file exists at all.
 */
export async function readHumanLeaseRaw(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<HumanLeaseSnapshot | undefined> {
  assertSafeSessionId(sessionId);
  const raw = await withSessionDirectory(sessionId, env, false,
    (dir, _permits, verify) => readVerifiedLease(dir, verify));
  if (raw === undefined) return undefined;
  const lease = parseHumanLease(raw);
  return lease === undefined ? { raw } : { raw, lease };
}

/**
 * Whether a lease is stale: its owner process is dead (or its PID was
 * reused), or its TTL elapsed without a heartbeat renewal. Either condition
 * alone is sufficient — a hung-but-alive owner that stops heartbeating is
 * just as reclaimable as a dead one.
 */
export function isHumanLeaseStale(lease: HumanLease, now: Date = new Date()): boolean {
  if (!identityIsAlive(lease.ownerPid, lease.ownerStartTicks)) return true;
  return now.getTime() > Date.parse(lease.expiresAt);
}

export interface AcquireHumanLeaseOptions extends TransportMetadata {
  ttlMs?: number;
  heartbeatMs?: number;
  drainTimeoutMs?: number;
  now?: Date;
  vncPid?: number;
  vncStartTimeTicks?: number;
  vncPort?: number;
  /**
   * Publish an atomic replacement reservation without draining or blocking
   * agent permits (#371).
   */
  reservationOnly?: boolean;
  /**
   * @internal Test hook, awaited right after the lease is durably created but
   * before draining begins. Lets a test hold the lease open while a peer
   * races it, proving a live lease is never stolen from under itself.
   */
  _afterCreate?: () => void | Promise<void>;
}

function buildHumanLease(
  sessionId: string,
  now: Date,
  opts: AcquireHumanLeaseOptions,
): HumanLease {
  if (!validTransportMetadata({ ...opts })) throw new Error("Invalid human lease transport metadata");
  const ttlMs = opts.ttlMs ?? HUMAN_LEASE_TTL_MS;
  const heartbeatMs = opts.heartbeatMs ?? HUMAN_LEASE_HEARTBEAT_MS;
  const ownerPid = process.pid;
  const ownerStartTicks = readProcessStartTicks(ownerPid);
  const lease: HumanLease = {
    leaseId: crypto.randomUUID(),
    sessionId,
    ownerPid,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    ttlMs,
    heartbeatMs,
    coordinatedRenewal: true,
  };
  if (ownerStartTicks !== undefined) lease.ownerStartTicks = ownerStartTicks;
  if (opts.inputTransport !== undefined) lease.inputTransport = opts.inputTransport;
  if (opts.viewerPid !== undefined) lease.viewerPid = opts.viewerPid;
  if (opts.viewerStartTicks !== undefined) lease.viewerStartTicks = opts.viewerStartTicks;
  if (opts.vncPid !== undefined) lease.vncPid = opts.vncPid;
  if (opts.vncStartTimeTicks !== undefined) {
    lease.vncStartTimeTicks = opts.vncStartTimeTicks;
  }
  if (opts.vncPort !== undefined) lease.vncPort = opts.vncPort;
  if (opts.reservationOnly === true) lease.reservationOnly = true;
  return lease;
}

async function createExclusiveHumanLeaseFile(
  dir: DirHandle,
  lease: HumanLease,
  sessionId: string,
  now: Date,
): Promise<void> {
  const tmp = `.human-lease-${crypto.randomUUID()}`;
  await dir.writeFileAtomic(tmp, `${JSON.stringify(lease)}\n`);
  try {
    await dir.linkChild(tmp, HUMAN_LEASE_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const raw = await readTextIfPresent(dir.resolve(HUMAN_LEASE_FILE));
    if (raw === undefined) {
      // Vanished between our failed create and this read (a peer released
      // it). Safe to retry from the caller's side; report as contention
      // rather than silently looping here.
      throw new HumanLeaseContentionError(sessionId);
    }
    const existing = parseHumanLease(raw);
    if (existing !== undefined && !isHumanLeaseStale(existing, now)) {
      throw new HumanLeaseHeldError(existing);
    }
    throw new StaleHumanLeaseError(raw, existing);
  } finally {
    // Cleanup must not turn a published lease into a failed acquisition.
    await dir.unlinkChild(tmp).catch(() => {});
  }
}

interface HumanLeaseClaim {
  lease: HumanLease;
  dir: DirHandle;
  permits: DirHandle;
}

async function publishHumanLease(sessionId: string, env: EnvLike, opts: AcquireHumanLeaseOptions): Promise<HumanLeaseClaim> {
  return withSessionDirectory(sessionId, env, true, async (dir, permits, verify, root) => {
    if (permits === undefined) throw new Error("Takeover permit directory is missing");
    const now = opts.now ?? new Date();
    const lease = buildHumanLease(sessionId, now, opts);
    const heldDir = await DirHandle.open(dir.resolve(), { followFinal: true });
    const heldPermits = await DirHandle.open(permits.resolve(), { followFinal: true }).catch(async (error: unknown) => {
      await heldDir.close();
      throw error;
    });
    let published = false;
    try {
      await createExclusiveHumanLeaseFile(heldDir, lease, sessionId, now);
      published = true;
      await verify();
      await assertInputOpen(sessionId, env, root.resolve(), "running");
      return { lease, dir: heldDir, permits: heldPermits };
    } catch (error) {
      if (published) await unlinkIfMatches(heldDir.resolve(HUMAN_LEASE_FILE), `${JSON.stringify(lease)}\n`).catch(() => {});
      await heldPermits.close();
      await heldDir.close();
      throw error;
    }
  });
}

/**
 * Acquire exclusive human control of a session: atomically link the
 * lease file, then wait for every agent permit that existed at that instant
 * to drain (finish, or be recognized as owned by a dead process and swept).
 *
 * A second acquisition attempt while the lease is live throws
 * `HumanLeaseHeldError` immediately — this is a single-winner primitive, not
 * a queue. An existing lease whose owner is dead or whose TTL elapsed throws
 * `StaleHumanLeaseError` so the caller can recover it (see
 * `clearStaleHumanLease`) and retry. If permits fail to drain in time, the
 * lease this call just created is released and `HumanLeaseDrainTimeoutError`
 * is thrown — "timeout aborts cleanly."
 */
export async function acquireHumanLease(
  sessionId: string,
  env: EnvLike = process.env,
  opts: AcquireHumanLeaseOptions = {},
): Promise<HumanLease> {
  assertSafeSessionId(sessionId);
  const root = path.dirname(sessionDataDir(sessionId, env));
  await assertInputOpen(sessionId, env, root, "running");
  const claim = await publishHumanLease(sessionId, env, opts);
  try {
    if (opts._afterCreate !== undefined) await opts._afterCreate();
    if (opts.reservationOnly !== true) {
      await drainAgentPermits(claim.permits, opts.drainTimeoutMs ?? HUMAN_LEASE_DRAIN_TIMEOUT_MS);
    }
    const verified = await withSessionDirectory(sessionId, env, false, async (_dir, _permits, verify, root) => {
      await verify();
      await assertInputOpen(sessionId, env, root.resolve(), "running");
      return true;
    });
    if (verified !== true) throw new Error(`Session ${sessionId} input storage disappeared`);
    return claim.lease;
  } catch (error) {
    await unlinkIfMatches(claim.dir.resolve(HUMAN_LEASE_FILE), `${JSON.stringify(claim.lease)}\n`).catch(() => {});
    throw error;
  } finally {
    await claim.permits.close();
    await claim.dir.close();
  }
}

/**
 * Clear a lease file identified as stale by `acquireHumanLease` (compare-and-
 * delete on its exact raw content), so a fresh acquisition can proceed. The
 * caller is responsible for stopping any writable VNC process the stale
 * lease recorded before calling this.
 */
export async function clearStaleHumanLease(
  sessionId: string,
  expectedRaw: string,
  env: EnvLike = process.env,
): Promise<boolean> {
  assertSafeSessionId(sessionId);
  return await withSessionDirectory(sessionId, env, false,
    (dir) => unlinkIfMatches(dir.resolve(HUMAN_LEASE_FILE), expectedRaw)) ?? false;
}

const LEASE_COORD_LOCK_TIMEOUT_MS = 5_000;

function leaseCoordLockAddress(dir: DirHandle): string {
  const uid = process.getuid?.() ?? 0;
  const key = crypto
    .createHash("sha256")
    .update(`${uid}\0${dir.stat.dev}\0${dir.stat.ino}`)
    .digest("hex")
    .slice(0, 32);
  return `\0pickforge-human-lease-${key}`;
}

async function tryBindLeaseCoordLock(address: string): Promise<net.Server | undefined> {
  return new Promise<net.Server | undefined>((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      server.close();
      if (error.code === "EADDRINUSE") resolve(undefined);
      else reject(error);
    });
    server.listen({ path: address }, () => resolve(server));
  });
}

async function withDirLeaseCoordLock<T>(dir: DirHandle, op: () => Promise<T>): Promise<T> {
  const address = leaseCoordLockAddress(dir);
  const deadline = Date.now() + LEASE_COORD_LOCK_TIMEOUT_MS;
  let server: net.Server | undefined;
  while (Date.now() < deadline) {
    server = await tryBindLeaseCoordLock(address);
    if (server !== undefined) break;
    await delay(10);
  }
  if (server === undefined) {
    throw new Error(`Timed out acquiring human lease coordination lock for ${dir.dir}`);
  }
  try {
    return await op();
  } finally {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
}

/**
 * Serialize human-lease renewals and stale-lease recovery on a kernel-managed
 * abstract Unix socket bound to the session directory inode (#371).
 */
export async function withHumanLeaseCoordLock<T>(
  sessionId: string,
  env: EnvLike,
  op: () => Promise<T>,
): Promise<T | undefined> {
  assertSafeSessionId(sessionId);
  return withSessionDirectory(sessionId, env, false, (dir) => withDirLeaseCoordLock(dir, op));
}

/**
 * Renew a held lease's TTL (and optionally patch in VNC metadata once
 * writable VNC has actually started). Verifies the caller still owns
 * `leaseId` before writing, and again immediately after, so a lease this
 * process no longer owns is never resurrected. Returns the updated lease, or
 * `undefined` if the lease is gone or owned by someone else.
 */
// In-process serialization per leaseId so an in-flight heartbeat renewal cannot
// interleave with or overwrite replacement VNC metadata or lease release (#369).
const leaseWriteQueues = new Map<string, Promise<void>>();

function withLeaseWriteQueue<T>(leaseId: string, op: () => Promise<T>): Promise<T> {
  const previous = leaseWriteQueues.get(leaseId) ?? Promise.resolve();
  const next = previous.then(op, op);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  leaseWriteQueues.set(leaseId, tail);
  void tail.finally(() => {
    if (leaseWriteQueues.get(leaseId) === tail) leaseWriteQueues.delete(leaseId);
  });
  return next;
}

export async function renewHumanLease(
  sessionId: string,
  leaseId: string,
  env: EnvLike = process.env,
  patch: TransportMetadata & { vncPid?: number; vncStartTimeTicks?: number; vncPort?: number } = {},
  now: Date = new Date(),
): Promise<HumanLease | undefined> {
  assertSafeSessionId(sessionId);
  if (!validTransportMetadata({ ...patch })) throw new Error("Invalid human lease transport metadata");
  return withLeaseWriteQueue(leaseId, () =>
    withSessionDirectory(sessionId, env, false, (dir, _permits, verify) =>
      withDirLeaseCoordLock(dir, async () => {
        const leasePath = dir.resolve(HUMAN_LEASE_FILE);
        const raw = await readTextIfPresent(leasePath);
        const current = raw === undefined ? undefined : parseHumanLease(raw);
        if (current === undefined || current.leaseId !== leaseId) return undefined;
        // A late renewal must not resurrect a lease after its TTL or process
        // identity expired, including while stale-lease recovery is in flight.
        if (isHumanLeaseStale(current, now)) return undefined;
        const updated: HumanLease = {
          ...current,
          expiresAt: new Date(now.getTime() + current.ttlMs).toISOString(),
          coordinatedRenewal: true,
        };
        if (patch.inputTransport !== undefined) updated.inputTransport = patch.inputTransport;
        if (patch.viewerPid !== undefined) updated.viewerPid = patch.viewerPid;
        if (patch.viewerStartTicks !== undefined) updated.viewerStartTicks = patch.viewerStartTicks;
        if (patch.vncPid !== undefined) {
          updated.vncPid = patch.vncPid;
          delete updated.vncPending;
        }
        if (patch.vncStartTimeTicks !== undefined) updated.vncStartTimeTicks = patch.vncStartTimeTicks;
        if (patch.vncPort !== undefined) updated.vncPort = patch.vncPort;
        await dir.writeFileAtomic(HUMAN_LEASE_FILE, `${JSON.stringify(updated)}\n`);
        const confirmedRaw = await readVerifiedLease(dir, verify);
        const confirmed = confirmedRaw === undefined ? undefined : parseHumanLease(confirmedRaw);
        return confirmed?.leaseId === leaseId ? confirmed : undefined;
      }),
    ),
  );
}

function matchesRecordedVnc(
  confirmed: HumanLease | undefined,
  leaseId: string,
  vnc: { vncPid: number; vncStartTimeTicks?: number; vncPort: number },
): boolean {
  if (confirmed === undefined || confirmed.leaseId !== leaseId) return false;
  if (confirmed.vncPending === true) return false;
  return (
    confirmed.vncPid === vnc.vncPid &&
    confirmed.vncStartTimeTicks === vnc.vncStartTimeTicks &&
    confirmed.vncPort === vnc.vncPort
  );
}

/**
 * Persist VNC metadata onto a matching lease record without extending its TTL,
 * so teardown recovery can still locate a replacement or partial server started
 * after the lease expired (#369).
 */
export async function recordHumanLeaseVnc(
  sessionId: string,
  leaseId: string,
  vnc: { vncPid: number; vncStartTimeTicks?: number; vncPort: number },
  env: EnvLike = process.env,
): Promise<HumanLease | undefined> {
  assertSafeSessionId(sessionId);
  return withLeaseWriteQueue(leaseId, () =>
    withSessionDirectory(sessionId, env, false, (dir, _permits, verify) =>
      withDirLeaseCoordLock(dir, async () => {
        const leasePath = dir.resolve(HUMAN_LEASE_FILE);
        const raw = await readTextIfPresent(leasePath);
        const current = raw === undefined ? undefined : parseHumanLease(raw);
        if (current === undefined || current.leaseId !== leaseId) return undefined;
        const updated: HumanLease = {
          ...current,
          vncPid: vnc.vncPid,
          vncStartTimeTicks: vnc.vncStartTimeTicks,
          vncPort: vnc.vncPort,
        };
        delete updated.vncPending;
        await dir.writeFileAtomic(HUMAN_LEASE_FILE, `${JSON.stringify(updated)}\n`);
        const confirmedRaw = await readVerifiedLease(dir, verify);
        const confirmed = confirmedRaw === undefined ? undefined : parseHumanLease(confirmedRaw);
        return matchesRecordedVnc(confirmed, leaseId, vnc) ? confirmed : undefined;
      }),
    ),
  );
}

/**
 * Mark or clear `vncPending` on a matching lease so stale recovery refuses to
 * release the lease while a writable VNC startup has not yet recorded its PID
 * or confirmed shutdown (#369).
 */
export async function setHumanLeaseVncPending(
  sessionId: string,
  leaseId: string,
  pending: boolean,
  env: EnvLike = process.env,
): Promise<HumanLease | undefined> {
  assertSafeSessionId(sessionId);
  return withLeaseWriteQueue(leaseId, () =>
    withSessionDirectory(sessionId, env, false, (dir, _permits, verify) =>
      withDirLeaseCoordLock(dir, async () => {
        const leasePath = dir.resolve(HUMAN_LEASE_FILE);
        const raw = await readTextIfPresent(leasePath);
        const current = raw === undefined ? undefined : parseHumanLease(raw);
        if (current === undefined || current.leaseId !== leaseId) return undefined;
        const updated: HumanLease = { ...current };
        if (pending) updated.vncPending = true;
        else delete updated.vncPending;
        await dir.writeFileAtomic(HUMAN_LEASE_FILE, `${JSON.stringify(updated)}\n`);
        const confirmedRaw = await readVerifiedLease(dir, verify);
        const confirmed = confirmedRaw === undefined ? undefined : parseHumanLease(confirmedRaw);
        if (confirmed?.leaseId !== leaseId) return undefined;
        return (confirmed.vncPending === true) === pending ? confirmed : undefined;
      }),
    ),
  );
}

/** Release a held lease by id (compare-and-delete). Best-effort/idempotent. */
export async function releaseHumanLease(
  sessionId: string,
  leaseId: string,
  env: EnvLike = process.env,
): Promise<boolean> {
  assertSafeSessionId(sessionId);
  return withLeaseWriteQueue(leaseId, async () =>
    await withSessionDirectory(sessionId, env, false, async (dir) => {
      const leasePath = dir.resolve(HUMAN_LEASE_FILE);
      const raw = await readTextIfPresent(leasePath);
      if (raw === undefined) return false;
      const current = parseHumanLease(raw);
      if (current?.leaseId !== leaseId) return false;
      return unlinkIfMatches(leasePath, raw);
    }) ?? false,
  );
}

export interface RecordTakeoverEvidenceOptions {
  env?: EnvLike;
  status?: "ok" | "error";
  artifacts?: string[];
}

/**
 * Append one best-effort takeover lifecycle-transition evidence action
 * (`takeover_start`, `takeover_return`, `takeover_timeout`,
 * `takeover_cancelled`, `takeover_recovered`, ...). Never throws — a
 * transition (VNC mode switch, lease release) must never fail because its
 * evidence entry could not be written.
 */
export async function recordTakeoverEvidence(
  projectDir: string,
  sessionId: string,
  tool: string,
  opts: RecordTakeoverEvidenceOptions = {},
): Promise<void> {
  try {
    if (!isEvidenceEnabled(await loadConfig(projectDir, opts.env))) return;
    const { run } = await beginEvidenceRun(
      projectDir,
      sessionId,
      { slug: "computer-use" },
      opts.env,
    );
    await appendAction(run, {
      actionId: crypto.randomUUID(),
      source: "takeover",
      tool,
      sessionId,
      startedAt: new Date().toISOString(),
      status: opts.status ?? "ok",
      ...(opts.artifacts === undefined ? {} : { artifacts: opts.artifacts }),
    });
  } catch {
    // Best-effort; see doc comment.
  }
}

/** Read-only classification of a session's takeover state. */
export interface TakeoverStatusResult {
  sessionId: string;
  /** True only while a live (non-stale) human lease is held. */
  active: boolean;
  lease?: HumanLease;
  /** True when a lease file exists but its owner is dead/expired. */
  stale?: boolean;
}

export async function getTakeoverStatus(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<TakeoverStatusResult> {
  assertSafeSessionId(sessionId);
  const lease = await readHumanLease(sessionId, env);
  if (lease === undefined || lease.reservationOnly === true) return { sessionId, active: false };
  if (isHumanLeaseStale(lease)) return { sessionId, active: false, lease, stale: true };
  return { sessionId, active: true, lease };
}

/**
 * Read-only recheck used by the fail-closed input/relay gate: returns the
 * blocking lease if human control is active or if a stale lease still has
 * unresolved writable VNC (`vncPending` or a still-recorded `vncPid` that
 * recovery has not confirmed stopped and cleared), and `undefined` otherwise.
 */
export async function checkHumanLeaseBusy(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<HumanLease | undefined> {
  const lease = await readHumanLease(sessionId, env);
  if (lease === undefined || lease.reservationOnly === true) return undefined;
  if (!isHumanLeaseStale(lease)) return lease;
  if (lease.vncPending === true || lease.vncPid !== undefined) return lease;
  return undefined;
}

async function inputIsClosed(id: string, root: string): Promise<boolean> {
  try {
    await fs.promises.lstat(path.join(root, sessionInputClosedName(id)));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Closure also makes an interrupted teardown eligible for a reaper retry. */
export async function isSessionInputClosed(id: string, env: EnvLike): Promise<boolean> {
  assertSafeSessionId(id);
  return inputIsClosed(id, path.dirname(sessionDataDir(id, env)));
}

async function assertInputNotClosed(id: string, root: string): Promise<void> {
  if (await inputIsClosed(id, root)) throw new Error(`Session input is closed for ${id}`);
}

async function assertInputOpen(id: string, env: EnvLike, root: string, status: "running" | "starting"): Promise<void> {
  const record = await getSession(id, env);
  await assertInputNotClosed(id, root);
  if (record?.status !== status) throw new Error(`Session ${id} is not ${status}; input is unavailable`);
}

async function markSessionCleanupPending(id: string, env: EnvLike): Promise<void> {
  // Startup can still publish ownership while its permit is held. In that
  // case closure alone records retry eligibility; never overwrite its record.
  try {
    await withSessionDirectory(id, env, false, async (_dir, permits, verify) => {
      if (permits !== undefined) await drainAgentPermits(permits, 0);
      await verify();
    });
  } catch {
    return;
  }
  const record = await getSession(id, env).catch(() => undefined);
  if (record === undefined) return;
  await updateSession(id, {
    status: "error",
    meta: { ...record.meta, [REAPER_CLEANUP_PENDING_META_KEY]: true },
  }, env).catch(() => {});
}

/** A closed session must remain eligible for retry after any teardown failure. */
export async function markSessionCleanupPendingIfInputClosed(id: string, env: EnvLike): Promise<void> {
  if (await inputIsClosed(id, path.dirname(sessionDataDir(id, env)))) await markSessionCleanupPending(id, env);
}

/** Acquire a short-lived marker recording that an agent action may run. */
export async function acquireAgentPermit(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<AgentPermit> {
  return acquirePermit(sessionId, env, "running");
}

async function acquirePermit(sessionId: string, env: EnvLike, status: "running" | "starting"): Promise<AgentPermit> {
  try {
    assertSafeSessionId(sessionId);
    await assertInputOpen(sessionId, env, path.dirname(sessionDataDir(sessionId, env)), status);
    return await withSessionDirectory(sessionId, env, true, async (session, permits, verify, root) => {
      if (permits === undefined) throw new Error("Takeover permit directory is missing");
      const dir = await DirHandle.open(permits.resolve(), { followFinal: true });
      try {
        const ownerPid = process.pid;
        const ownerStartTicks = readProcessStartTicks(ownerPid);
        const permitId = crypto.randomUUID();
        const record: Omit<AgentPermit, "path"> = {
          permitId,
          sessionId,
          ownerPid,
          createdAt: new Date().toISOString(),
        };
        if (ownerStartTicks !== undefined) record.ownerStartTicks = ownerStartTicks;
        const name = `${permitId}.json`;
        const raw = `${JSON.stringify(record)}\n`;
        const tmp = `.agent-permit-${crypto.randomUUID()}`;
        await dir.writeFileAtomic(tmp, raw);
        try {
          await dir.linkChild(tmp, name);
        } finally {
          await dir.unlinkChild(tmp).catch(() => {});
        }
        // A successful re-check means this file predates closure. Teardown
        // lists this bound directory and waits; otherwise no action can run.
        await (async () => {
          await verify();
          await assertInputOpen(sessionId, env, root.resolve(), status);
        })().catch(async (error: unknown) => {
          await unlinkIfMatches(dir.resolve(name), raw).catch(() => {});
          throw error;
        });
        const permit = { ...record, path: path.join(session.dir, AGENT_PERMITS_DIR, name) };
        permitDirectories.set(permit, { dir, name, raw });
        return permit;
      } catch (error) {
        await dir.close();
        throw error;
      }
    });
  } catch (error) {
    throw agentPermitError(error);
  }
}

/** Release a previously-acquired agent permit. Best-effort/idempotent. */
export async function releaseAgentPermit(permit: AgentPermit): Promise<void> {
  const held = permitDirectories.get(permit);
  if (held === undefined) return;
  permitDirectories.delete(permit);
  try {
    await unlinkIfMatches(held.dir.resolve(held.name), held.raw);
  } finally {
    await held.dir.close();
  }
}

async function drainAgentPermits(
  dir: DirHandle,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  // Staging names have no .json suffix. Only complete, linked files are permits.
  const entries = (await dir.readEntryNames()).filter((name) => name.endsWith(".json"));
  const pending = new Set(entries);
  const deadline = Date.now() + timeoutMs;

  while (pending.size > 0) {
    signal?.throwIfAborted();
    for (const name of Array.from(pending)) {
      const full = dir.resolve(name);
      const raw = await readTextIfPresent(full);
      if (raw === undefined) {
        pending.delete(name);
        continue;
      }
      const record = parseAgentPermitRecord(raw);
      if (record === undefined || !identityIsAlive(record.ownerPid, record.ownerStartTicks)) {
        // Sweep corrupt records and permits whose owning process died.
        await unlinkIfPresent(full).catch(() => {});
        pending.delete(name);
      }
    }
    if (pending.size === 0) return;
    if (Date.now() >= deadline) {
      throw new HumanLeaseDrainTimeoutError(
        [...pending].map((name) => name.replace(/\.json$/, "")),
      );
    }
    await delay(DRAIN_POLL_MS, undefined, { signal });
  }
}

/** Teardown keeps all resources when existing input cannot drain. */
export class SessionInputDrainTimeoutError extends Error {
  readonly code = "session_input_drain_timeout";
  readonly pendingPermitIds: string[];
  constructor(id: string, cause: HumanLeaseDrainTimeoutError) {
    super(`Timed out draining agent input for session ${id}; pending permits: ${cause.pendingPermitIds.join(", ")}`, { cause });
    this.name = "SessionInputDrainTimeoutError";
    this.pendingPermitIds = cause.pendingPermitIds;
  }
}

async function closeSessionInput(id: string, env: EnvLike): Promise<void> {
  const root = path.dirname(sessionDataDir(id, env));
  await ensureDir(root);
  await withDirHandle(DirHandle.open(root), async (dir) => {
    const marker = await dir.openFile(sessionInputClosedName(id), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    await marker?.close();
  });
}

export async function stopSessionAgentInput(
  id: string,
  env: EnvLike = process.env,
  timeoutMs = SESSION_INPUT_DRAIN_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<void> {
  assertSafeSessionId(id);
  try {
    signal?.throwIfAborted();
    // Closure precedes the listing. Only permits published before closure can
    // pass their re-check, and identity verification pins the same directory.
    await closeSessionInput(id, env);
    await withSessionDirectory(id, env, false, async (_dir, permits, verify) => {
      if (permits !== undefined) await drainAgentPermits(permits, timeoutMs, signal);
      signal?.throwIfAborted();
      await verify();
    });
  } catch (error) {
    await markSessionCleanupPendingIfInputClosed(id, env).catch(() => {});
    if (error instanceof HumanLeaseDrainTimeoutError) throw new SessionInputDrainTimeoutError(id, error);
    throw error;
  }
}

/** Hold startup authority until all resource ownership has been published. */
export async function withSessionStartupPermit<T>(
  id: string,
  env: EnvLike,
  action: (checkInput: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const root = path.dirname(sessionDataDir(id, env));
  return runWithPermit(await acquirePermit(id, env, "starting"), env, async () => {
    const result = await action(() => assertInputOpen(id, env, root, "starting"));
    await assertInputNotClosed(id, root).catch(async (error: unknown) => {
      await markSessionCleanupPending(id, env);
      throw error;
    });
    return result;
  });
}

/**
 * Run `action` while holding a fail-closed agent permit: acquire the permit,
 * recheck for a live human lease, execute only if none is found, then
 * release the permit in `finally`. Human control throws `HumanControlActiveError`.
 * Other acquisition or recheck failures throw `AgentPermitUnavailableError`.
 * These failures never run `action`. Action and release errors propagate unchanged.
 */
export async function withAgentPermit<T>(
  sessionId: string,
  env: EnvLike,
  action: () => Promise<T>,
): Promise<T> {
  return runWithPermit(await acquireAgentPermit(sessionId, env), env, action);
}

async function runWithPermit<T>(permit: AgentPermit, env: EnvLike, action: () => Promise<T>): Promise<T> {
  try {
    const lease = await checkHumanLeaseBusy(permit.sessionId, env);
    if (lease !== undefined) {
      throw new HumanControlActiveError(lease);
    }
  } catch (error) {
    await releaseAgentPermit(permit).catch(() => {});
    throw agentPermitError(error);
  }
  try {
    return await action();
  } finally {
    await releaseAgentPermit(permit);
  }
}
