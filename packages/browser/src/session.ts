import fs from "node:fs";
import path from "node:path";
import {
  REAPER_CLEANUP_PENDING_META_KEY,
  createSession,
  destroySessionRecord,
  stopSessionAgentInput,
  withSessionStartupPermit,
  markSessionCleanupPendingIfInputClosed,
  SESSION_DESTROY_DRAIN_TIMEOUT_MS,
  retainSessionLogs,
  getSession,
  isPidAlive,
  isProfileConfined,
  processIdentityMatches,
  reapDeadRunningSessions,
  readHumanLease,
  readProcessIdentity,
  readPickforgeEnv,
  sessionDataDir,
  startDaemon,
  stopOwnedDaemonGroup,
  stopProcessGroupVerified,
  updateSession,
  type BrowserSessionInfo,
  type DesktopSessionInfo,
  type EnvLike,
  type LocalSessionTeardownFinalizer,
  type OwnedDaemonHandle,
  type ProcessIdentity,
  type SessionRecord,
} from "@pickforge/lab-core";
import {
  XvfbStartError,
  isDisplayAlive,
  startXvfb,
  stopOwnedSessionVnc,
  stopSessionViewer,
  withSessionVncLock,
  type SessionTeardownOptions,
  type XvfbHandle,
  type XvfbPartialStart,
} from "@pickforge/lab-desktop-linux";
import { buildChromeArgs } from "./args.js";
import { requireChromeBinary } from "./detect.js";
import {
  browserRuntimeLayout,
  buildBrowserEnv,
  type BrowserRuntimeLayout,
} from "./env.js";
import {
  readCdpEndpoint,
  readDevToolsBrowserVersion,
  requestCdpBrowserClose,
  waitForCdpEndpoint,
  type CdpEndpoint,
} from "./devtools.js";
import { buildSupervisedBrowserCommand } from "./supervisor.js";
import {
  abandonedBrowserProfileStartup,
  claimBrowserProfile,
  releaseBrowserProfile,
  validateBrowserProfileName,
} from "./profiles.js";
import { asError, sleep } from "./util.js";

// A cold Chrome can need more than 20 seconds under shared CI load. Keep the
// budget bounded; failures print the redacted log tail and readiness state.
const DEFAULT_CDP_TIMEOUT_MS = 45_000;
// A browser session also launches a heavy real Chrome, so its private Xvfb can
// be scheduled slowly on a busy host. Give the display generous headroom rather
// than the display supervisor's default so a loaded machine does not fail the
// whole create.
const DEFAULT_XVFB_WAIT_TIMEOUT_MS = 30_000;
// Allocate browser displays from a range separate from desktop sessions (which
// start at :90) so the two kinds never contend for the same display number.
const BROWSER_DISPLAY_START = 200;

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new Error("Browser session creation aborted by the client");
  }
}

export interface CreateBrowserSessionOptions {
  projectDir: string;
  profile?: string;
  /** Human-readable activity title, already parsed. */
  title?: string;
  /** Registry env (PICKFORGE_HOME) for session records. */
  registryEnv?: EnvLike;
  /** Spawn env: source for PATH, locale, and Chrome binary detection. */
  env?: EnvLike;
  width?: number;
  height?: number;
  binaryPath?: string;
  noSandbox?: boolean;
  extraArgs?: string[];
  startUrl?: string;
  cdpTimeoutMs?: number;
  xvfbWaitTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface BrowserSessionHandle {
  id: string;
  display: string;
  xvfbPid: number;
  browserPid: number;
  profileDir: string;
  binaryPath: string;
  logDir: string;
}

export interface BrowserSessionStatus {
  record: SessionRecord;
  xvfbAlive: boolean;
  displayAlive: boolean;
  browserAlive: boolean;
  /** True only when both legs (Xvfb display and Chrome identity) are live. */
  alive: boolean;
}

export function browserSessionLogDir(
  id: string,
  registryEnv: EnvLike = process.env,
): string {
  return sessionDataDir(id, registryEnv);
}

/**
 * Read the CDP endpoint the session's supervisor published. Only this
 * session's own socket is accepted, so an edited file cannot point a client
 * at another socket. A session without the file has none, such as one created
 * by an older Pickforge that served CDP on a TCP port.
 */
export async function readBrowserSessionCdpEndpoint(
  id: string,
  registryEnv: EnvLike = process.env,
): Promise<CdpEndpoint | undefined> {
  const layout = browserRuntimeLayout(browserSessionLogDir(id, registryEnv));
  const endpoint = await readCdpEndpoint(layout.cdpEndpointFile);
  if (endpoint !== undefined && endpoint.socketPath !== layout.cdpSocketPath) {
    throw new Error(`Refusing CDP endpoint file ${layout.cdpEndpointFile}: it names a socket outside browser session ${id}`);
  }
  return endpoint;
}

function hasErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/**
 * Publish the short `/tmp` alias Chrome uses as `TMPDIR` (see
 * `BrowserRuntimeLayout.chromeTmpDir`). Chrome's process singleton binds a Unix
 * socket at `$TMPDIR/<random>/SingletonSocket`, and `sun_path` allows only 108
 * bytes, so a deeply nested `PICKFORGE_HOME` made headed Chrome abort with
 * "Socket path too long". The alias is a symlink into the session's own temp
 * directory, so the socket and every temp file still live under the session
 * directory and disappear with it. The per-uid alias root must be a real
 * directory owned by this uid at mode 0700; anything else is refused rather
 * than followed. The key is derived from the session directory, so an entry
 * already at the alias path is either this session's own alias (reused as is),
 * a dangling symlink left when a session directory was removed without a
 * destroy (replaced: only this uid can create entries in the root), or
 * something else, which is refused.
 *
 * @internal Exported for tests only.
 */
export async function ensureChromeTmpAlias(layout: BrowserRuntimeLayout): Promise<void> {
  const root = path.dirname(layout.chromeTmpDir);
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
  const rootStat = await fs.promises.lstat(root);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (
    !rootStat.isDirectory() ||
    rootStat.isSymbolicLink() ||
    (uid !== undefined && rootStat.uid !== uid)
  ) {
    throw new Error(`Refusing unsafe browser temp alias root: ${root}`);
  }
  await fs.promises.chmod(root, 0o700);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.promises.symlink(layout.tmpDir, layout.chromeTmpDir, "dir");
      return;
    } catch (error) {
      if (!hasErrnoCode(error, "EEXIST")) throw error;
      const existing = await classifyExistingAlias(layout);
      if (existing === "own") return;
      if (existing === "foreign" || attempt > 0) {
        throw new Error(`Browser temp alias already exists: ${layout.chromeTmpDir}`);
      }
      await fs.promises.unlink(layout.chromeTmpDir);
    }
  }
}

/**
 * What currently sits at the alias path: this session's own alias (`own`),
 * a dangling symlink whose target is gone (`dangling`), or anything else
 * (`foreign`): a symlink to a live directory that is not ours, or a real
 * file or directory.
 */
async function classifyExistingAlias(
  layout: BrowserRuntimeLayout,
): Promise<"own" | "dangling" | "foreign"> {
  const stat = await fs.promises.lstat(layout.chromeTmpDir);
  if (!stat.isSymbolicLink()) return "foreign";
  const target = await fs.promises.readlink(layout.chromeTmpDir);
  if (
    path.resolve(path.dirname(layout.chromeTmpDir), target) ===
    path.resolve(layout.tmpDir)
  ) {
    return "own";
  }
  try {
    await fs.promises.stat(layout.chromeTmpDir);
    return "foreign";
  } catch (error) {
    return hasErrnoCode(error, "ENOENT") ? "dangling" : "foreign";
  }
}

/**
 * Remove the alias published by `ensureChromeTmpAlias`. Only a symlink that
 * resolves to this session's own temp directory is unlinked; a missing alias is
 * fine, and anything else at that path (a real directory, a symlink elsewhere)
 * is reported as a cleanup failure instead of being removed. The per-uid root
 * is removed only once it is empty.
 *
 * @internal Exported for tests only.
 */
export async function removeChromeTmpAlias(layout: BrowserRuntimeLayout): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(layout.chromeTmpDir);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) return;
    throw error;
  }
  const target = stat.isSymbolicLink()
    ? await fs.promises.readlink(layout.chromeTmpDir)
    : undefined;
  if (
    target === undefined ||
    path.resolve(path.dirname(layout.chromeTmpDir), target) !==
      path.resolve(layout.tmpDir)
  ) {
    throw new Error(`Refusing to remove unowned browser temp alias: ${layout.chromeTmpDir}`);
  }
  await fs.promises.unlink(layout.chromeTmpDir);
  try {
    await fs.promises.rmdir(path.dirname(layout.chromeTmpDir));
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTEMPTY")) {
      throw error;
    }
  }
}

async function makeRuntimeDirs(layout: BrowserRuntimeLayout): Promise<void> {
  const dirs = [
    path.dirname(layout.profileDir),
    layout.profileDir,
    layout.homeDir,
    layout.xdgConfigHome,
    layout.xdgCacheHome,
    path.join(layout.homeDir, ".local"),
    layout.xdgDataHome,
    layout.xdgStateHome,
    layout.tmpDir,
    layout.xdgRuntimeDir,
  ];
  for (const dir of dirs) {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    // mkdir's mode is still filtered by umask and does not change an existing
    // directory, so enforce private permissions explicitly on every level.
    await fs.promises.chmod(dir, 0o700);
  }
  await ensureChromeTmpAlias(layout);
}

async function removeRuntimeData(
  layout: BrowserRuntimeLayout,
  profileDir = layout.profileDir,
): Promise<Error[]> {
  const failures: Error[] = [];
  try {
    await removeChromeTmpAlias(layout);
  } catch (error) {
    failures.push(asError(error));
  }
  for (const dir of [
    profileDir,
    layout.homeDir,
    layout.xdgRuntimeDir,
    layout.tmpDir,
    layout.cdpEndpointFile,
  ]) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
    } catch (error) {
      failures.push(asError(error));
    }
  }
  return failures;
}

/**
 * Stop a browser's process group, re-verifying the group-leader identity before
 * every signal so a reused PID is never killed. Returns whether the group is
 * confirmed gone; the caller must not delete the profile until it is.
 */
async function stopBrowserGroup(
  identity: ProcessIdentity | undefined,
): Promise<{ gone: boolean; error?: Error }> {
  if (identity === undefined) {
    return { gone: true };
  }
  try {
    const result = await stopProcessGroupVerified(identity);
    return {
      gone:
        result.outcome === "terminated" || result.outcome === "already-dead",
    };
  } catch (error) {
    return { gone: false, error: asError(error) };
  }
}

/** Flush named-profile cookies before the verified group-stop fallback. */
async function closeNamedProfileBrowser(record: SessionRecord, env: EnvLike, signal?: AbortSignal): Promise<void> {
  const browser = record.browser;
  if (namedProfile(record) === undefined || browser === undefined) return;
  const identity = { pid: browser.browserPid, startTicks: browser.browserStartTimeTicks };
  if (!processIdentityMatches(identity)) return;
  try {
    signal?.throwIfAborted();
    const endpoint = await readBrowserSessionCdpEndpoint(record.id, env);
    if (endpoint === undefined || !processIdentityMatches(identity)) return;
    if (!await requestCdpBrowserClose(endpoint.socketPath, undefined, signal)) return;
    const deadline = Date.now() + 10_000;
    while (processIdentityMatches(identity) && Date.now() < deadline) await sleep(50, signal);
  } catch {
    // CDP is best effort. Always continue to the verified group stop.
  }
}

function ownedDaemonExited(daemon: OwnedDaemonHandle): boolean {
  return daemon.child.exitCode !== null || daemon.child.signalCode !== null;
}

async function waitForOwnedIdentity(
  daemon: OwnedDaemonHandle,
): Promise<ProcessIdentity | undefined> {
  const deadline = Date.now() + 1_000;
  for (;;) {
    const identity = readProcessIdentity(daemon.pid);
    if (identity !== undefined) return identity;
    if (ownedDaemonExited(daemon) || Date.now() >= deadline) return undefined;
    await sleep(10);
  }
}

/**
 * Stop an owned Chrome supervisor before its `/proc`-backed identity has been
 * captured. Shared with the Xvfb supervisor (pickforge/pickforge#57) so both
 * use one group-kill-and-confirm implementation; see `stopOwnedDaemonGroup`
 * for the pid-reuse reasoning behind each branch.
 */
async function stopOwnedBrowserDaemon(
  daemon: OwnedDaemonHandle,
): Promise<boolean> {
  return stopOwnedDaemonGroup(daemon);
}

interface BrowserCreationContext {
  opts: CreateBrowserSessionOptions;
  registryEnv: EnvLike;
  spawnEnv: EnvLike;
  binaryPath: string;
  record: SessionRecord;
  logDir: string;
  layout: BrowserRuntimeLayout;
  profileDir: string;
}

interface BrowserCreationState {
  xvfb?: XvfbHandle;
  xvfbPartial?: XvfbPartialStart;
  xvfbIdentity?: ProcessIdentity;
  browserIdentity?: ProcessIdentity;
  browserDaemon?: OwnedDaemonHandle;
}

async function launchBrowserDaemon(
  ctx: BrowserCreationContext,
  xvfb: XvfbHandle,
): Promise<OwnedDaemonHandle> {
  const args = buildChromeArgs({
    profileDir: ctx.profileDir,
    width: xvfb.width,
    height: xvfb.height,
    noSandbox:
      ctx.opts.noSandbox ??
      readPickforgeEnv(ctx.spawnEnv, "CHROME_NO_SANDBOX") === "1",
    ...(ctx.opts.extraArgs === undefined
      ? {}
      : { extraArgs: ctx.opts.extraArgs }),
    ...(ctx.opts.startUrl === undefined
      ? {}
      : { startUrl: ctx.opts.startUrl }),
  });
  const childEnv = buildBrowserEnv({
    display: xvfb.display,
    layout: ctx.layout,
    sourceEnv: ctx.spawnEnv,
  });
  assertNotAborted(ctx.opts.signal);
  const supervised = buildSupervisedBrowserCommand(
    process.execPath,
    ctx.binaryPath,
    args,
    { endpointFile: ctx.layout.cdpEndpointFile, socketPath: ctx.layout.cdpSocketPath },
  );
  return startDaemon(supervised.command, supervised.args, {
    logDir: ctx.logDir,
    name: "chrome",
    env: childEnv,
    cleanEnv: true,
    owned: true,
  });
}

async function waitForReadyEndpoint(
  ctx: BrowserCreationContext,
  state: BrowserCreationState,
): Promise<CdpEndpoint> {
  const { browserDaemon, browserIdentity } = state;
  if (browserDaemon === undefined || browserIdentity === undefined) {
    throw new Error("Chrome startup state is incomplete");
  }
  const timeoutMs = ctx.opts.cdpTimeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
  const waited = await waitForCdpEndpoint({
    endpointFile: ctx.layout.cdpEndpointFile,
    logPath: browserDaemon.logPath,
    timeoutMs,
    isAlive: () => processIdentityMatches(browserIdentity),
    signal: ctx.opts.signal,
  });
  if (waited.ok) return waited.endpoint;
  if (waited.reason === "aborted") {
    throw new Error("Browser session creation aborted by the client");
  }
  const failureSummary =
    waited.reason === "exited"
      ? "Chrome exited during startup"
      : `Chrome startup timed out after ${timeoutMs}ms`;
  throw new Error(`${failureSummary}.\n${waited.diagnostics}`);
}

async function finishBrowserStartup(
  ctx: BrowserCreationContext,
  state: BrowserCreationState,
  desktop: DesktopSessionInfo,
  checkInput: () => Promise<void>,
): Promise<BrowserSessionHandle> {
  await checkInput();
  const xvfb = state.xvfb;
  if (xvfb === undefined) throw new Error("Xvfb startup state is incomplete");
  const browserDaemon = await launchBrowserDaemon(ctx, xvfb);
  state.browserDaemon = browserDaemon;
  const browserIdentity = await waitForOwnedIdentity(browserDaemon);
  if (browserIdentity === undefined) {
    throw new Error(
      `Chrome process ${browserDaemon.pid} could not be identified during startup; ` +
        `check the log at ${browserDaemon.logPath}`,
    );
  }
  state.browserIdentity = browserIdentity;
  const startingBrowser: BrowserSessionInfo = {
    browserPid: browserIdentity.pid,
    browserStartTimeTicks: browserIdentity.startTicks,
    binaryPath: ctx.binaryPath,
    profileMode: ctx.opts.profile === undefined ? "ephemeral" : "named",
    ...(ctx.opts.profile === undefined ? {} : { profileName: ctx.opts.profile }),
    profileDir: ctx.profileDir,
  };
  await updateSession(
    ctx.record.id,
    { desktop, browser: startingBrowser },
    ctx.registryEnv,
  );
  browserDaemon.release();

  const endpoint = await waitForReadyEndpoint(ctx, state);
  if (!processIdentityMatches(browserIdentity)) {
    throw new Error(
      `Chrome process ${browserDaemon.pid} vanished right after startup; ` +
        `check the log at ${browserDaemon.logPath}`,
    );
  }
  // Capture the browser build once, while the endpoint is known ready, so run
  // creation later reads it from the session record without any network call.
  const browserVersion = await readDevToolsBrowserVersion(
    endpoint.socketPath,
    undefined,
    ctx.opts.signal,
  );
  const browser: BrowserSessionInfo = {
    ...startingBrowser,
    ...(browserVersion === undefined ? {} : { browserVersion }),
  };
  assertNotAborted(ctx.opts.signal);
  await updateSession(ctx.record.id, { desktop, browser }, ctx.registryEnv);
  await checkInput();
  await updateSession(
    ctx.record.id,
    { status: "running" },
    ctx.registryEnv,
  );
  assertNotAborted(ctx.opts.signal);

  return {
    id: ctx.record.id,
    display: xvfb.display,
    xvfbPid: xvfb.pid,
    browserPid: browserIdentity.pid,
    profileDir: ctx.profileDir,
    binaryPath: ctx.binaryPath,
    logDir: ctx.logDir,
  };
}

async function stopFailedBrowser(
  state: BrowserCreationState,
): Promise<boolean> {
  if (state.browserIdentity !== undefined) {
    return (await stopBrowserGroup(state.browserIdentity)).gone;
  }
  if (state.browserDaemon !== undefined) {
    return stopOwnedBrowserDaemon(state.browserDaemon);
  }
  return true;
}

async function stopFailedXvfb(
  state: BrowserCreationState,
  browserGone: boolean,
): Promise<boolean> {
  if (state.xvfb === undefined) {
    return state.xvfbPartial?.cleanupConfirmed ?? true;
  }
  if (!browserGone || state.xvfbIdentity === undefined) return false;
  return (await stopBrowserGroup(state.xvfbIdentity)).gone;
}

function failedDesktopInfo(
  state: BrowserCreationState,
): DesktopSessionInfo | undefined {
  const knownXvfb = state.xvfb ?? state.xvfbPartial;
  if (knownXvfb === undefined) return undefined;
  const startTicks =
    state.xvfbPartial?.pid === knownXvfb.pid
      ? state.xvfbPartial.startTimeTicks
      : state.xvfbIdentity?.startTicks;
  return {
    display: knownXvfb.display,
    xvfbPid: knownXvfb.pid,
    ...(startTicks === undefined ? {} : { xvfbStartTimeTicks: startTicks }),
    width: knownXvfb.width,
    height: knownXvfb.height,
  };
}

function failedBrowserInfo(
  ctx: BrowserCreationContext,
  state: BrowserCreationState,
): BrowserSessionInfo | undefined {
  if (state.browserIdentity === undefined) return undefined;
  return {
    browserPid: state.browserIdentity.pid,
    browserStartTimeTicks: state.browserIdentity.startTicks,
    binaryPath: ctx.binaryPath,
    profileMode: ctx.opts.profile === undefined ? "ephemeral" : "named",
    ...(ctx.opts.profile === undefined ? {} : { profileName: ctx.opts.profile }),
    profileDir: ctx.profileDir,
  };
}

async function failBrowserCreation(
  ctx: BrowserCreationContext,
  state: BrowserCreationState,
  error: unknown,
): Promise<never> {
  try {
    await stopSessionAgentInput(ctx.record.id, ctx.registryEnv);
  } catch (cleanup) {
    state.browserDaemon?.release();
    await updateSession(ctx.record.id, {
      status: "error",
      desktop: failedDesktopInfo(state),
      browser: failedBrowserInfo(ctx, state),
      meta: { ...ctx.record.meta, [REAPER_CLEANUP_PENDING_META_KEY]: true },
    }, ctx.registryEnv).catch(() => {});
    throw new AggregateError([error, cleanup], `${asError(error).message}; ${asError(cleanup).message}`, { cause: error });
  }
  const browserGone = await stopFailedBrowser(state);
  state.browserDaemon?.release();
  const xvfbGone = await stopFailedXvfb(state, browserGone);
  const runtimeFailures =
    browserGone && xvfbGone ? await removeRuntimeData(ctx.layout) : [];
  const cleanupComplete =
    browserGone && xvfbGone && runtimeFailures.length === 0;
  const desktop = failedDesktopInfo(state);
  const browser = failedBrowserInfo(ctx, state);
  const clearedMeta = { ...ctx.record.meta };
  delete clearedMeta[REAPER_CLEANUP_PENDING_META_KEY];
  await updateSession(
    ctx.record.id,
    cleanupComplete
      ? {
          status: "error",
          desktop: undefined,
          browser: undefined,
          meta: clearedMeta,
        }
      : {
          status: "error",
          meta: {
            ...ctx.record.meta,
            [REAPER_CLEANUP_PENDING_META_KEY]: true,
          },
          ...(desktop === undefined ? {} : { desktop }),
          ...(browser === undefined ? {} : { browser }),
        },
    ctx.registryEnv,
  ).catch(() => {});
  if (cleanupComplete && ctx.opts.profile !== undefined) {
    await releaseBrowserProfile(ctx.opts.profile, ctx.record.id, ctx.registryEnv);
  }
  throw error;
}

async function recordPendingStartup(ctx: BrowserCreationContext, state: BrowserCreationState): Promise<void> {
  await updateSession(ctx.record.id, {
    status: "error",
    desktop: failedDesktopInfo(state),
    browser: failedBrowserInfo(ctx, state),
    meta: { ...ctx.record.meta, [REAPER_CLEANUP_PENDING_META_KEY]: true },
  }, ctx.registryEnv);
}

async function startBrowserSession(
  ctx: BrowserCreationContext,
  state: BrowserCreationState,
  checkInput: () => Promise<void>,
): Promise<BrowserSessionHandle> {
  const { opts, registryEnv, spawnEnv, record, logDir, layout } = ctx;
  assertNotAborted(opts.signal);
  await checkInput();
  if (opts.profile !== undefined) {
    ctx.profileDir = await claimBrowserProfile(opts.profile, record.id, registryEnv);
  }
  await makeRuntimeDirs(layout);

  try {
    state.xvfb = await startXvfb({
      ...(opts.width !== undefined ? { width: opts.width } : {}),
      ...(opts.height !== undefined ? { height: opts.height } : {}),
      logDir,
      env: spawnEnv,
      waitTimeoutMs: opts.xvfbWaitTimeoutMs ?? DEFAULT_XVFB_WAIT_TIMEOUT_MS,
      displayStart: BROWSER_DISPLAY_START,
      signal: opts.signal,
      onSpawn: async (partial) => {
        state.xvfbPartial = partial;
        await updateSession(
          record.id,
          {
            desktop: {
              display: partial.display,
              xvfbPid: partial.pid,
              xvfbStartTimeTicks: partial.startTimeTicks,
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
  const xvfb = state.xvfb;
  if (xvfb === undefined) throw new Error("Xvfb did not return a handle");
  state.xvfbIdentity = {
    pid: xvfb.pid,
    startTicks: xvfb.startTimeTicks,
  };
  const desktop: DesktopSessionInfo = {
    display: xvfb.display,
    xvfbPid: xvfb.pid,
    xvfbStartTimeTicks: state.xvfbIdentity.startTicks,
    width: xvfb.width,
    height: xvfb.height,
  };

  return await finishBrowserStartup(ctx, state, desktop, checkInput);
}

async function recoverProfileStartup(name: string | undefined, registryEnv: EnvLike): Promise<void> {
  if (name === undefined) return;
  const id = await abandonedBrowserProfileStartup(name, registryEnv);
  if (id === undefined) return;
  try {
    await destroyBrowserSession(id, registryEnv);
  } catch (error) {
    // Another creator may have completed the same recovery under the session lock.
    if (await getSession(id, registryEnv) !== undefined) throw error;
  }
}

/**
 * Create an isolated headed-Chrome session: a private Xvfb display plus headed
 * Chrome on a private profile, with CDP on a private Unix socket. A partial
 * failure tears down every process and deletes ephemeral profiles before rethrowing.
 * If cleanup cannot be confirmed, the error record retains every known
 * identity and is marked for a later reaper retry.
 */
export async function createBrowserSession(
  opts: CreateBrowserSessionOptions,
): Promise<BrowserSessionHandle> {
  const registryEnv = opts.registryEnv ?? process.env;
  const spawnEnv = opts.env ?? process.env;
  assertNotAborted(opts.signal);
  if (opts.profile !== undefined) validateBrowserProfileName(opts.profile);
  const binaryPath = requireChromeBinary({
    env: spawnEnv,
    ...(opts.binaryPath !== undefined ? { binaryPath: opts.binaryPath } : {}),
  });

  await recoverProfileStartup(opts.profile, registryEnv);
  await reapDeadRunningSessions(registryEnv, {
    browser: {
      teardown: (id, finalize, options) =>
        teardownBrowserSession(id, registryEnv, finalize, options),
    },
  });
  assertNotAborted(opts.signal);
  const record = await createSession(
    {
      type: "browser",
      projectDir: opts.projectDir,
      ...(opts.title === undefined ? {} : { title: opts.title }),
      ...(opts.profile === undefined ? {} : { meta: { browserProfile: opts.profile } }),
    },
    registryEnv,
  );
  const logDir = browserSessionLogDir(record.id, registryEnv);
  const layout = browserRuntimeLayout(logDir);

  const ctx: BrowserCreationContext = {
    opts,
    registryEnv,
    spawnEnv,
    binaryPath,
    record,
    logDir,
    layout,
    profileDir: layout.profileDir,
  };
  const state: BrowserCreationState = {};
  try {
    return await withSessionStartupPermit(record.id, registryEnv, async (checkInput) => {
      try {
        return await startBrowserSession(ctx, state, checkInput);
      } catch (error) {
        // Preserve partial ownership before releasing the startup permit.
        await recordPendingStartup(ctx, state).catch(() => {});
        throw error;
      }
    });
  } catch (error) {
    try {
      return await withSessionVncLock(record.id, registryEnv, async () => {
        if (await getSession(record.id, registryEnv) === undefined) {
          state.browserDaemon?.release();
          throw error;
        }
        return failBrowserCreation(ctx, state, error);
      });
    } catch (cleanup) {
      if (cleanup !== error) {
        await markSessionCleanupPendingIfInputClosed(record.id, registryEnv).catch(() => {});
      }
      throw cleanup;
    }
  }
}

export async function getBrowserSessionStatus(
  id: string,
  registryEnv: EnvLike = process.env,
): Promise<BrowserSessionStatus> {
  const record = await getSession(id, registryEnv);
  if (record === undefined) {
    throw new Error(`Browser session not found: ${id}`);
  }
  const desktop = record.desktop;
  const browser = record.browser;
  const xvfbAlive =
    desktop?.xvfbPid !== undefined &&
    desktop.xvfbStartTimeTicks !== undefined &&
    processIdentityMatches({
      pid: desktop.xvfbPid,
      startTicks: desktop.xvfbStartTimeTicks,
    });
  const displayAlive = desktop !== undefined && isDisplayAlive(desktop.display);
  const browserAlive =
    browser !== undefined &&
    processIdentityMatches({
      pid: browser.browserPid,
      startTicks: browser.browserStartTimeTicks,
    });
  return {
    record,
    xvfbAlive,
    displayAlive,
    browserAlive,
    alive: xvfbAlive && displayAlive && browserAlive,
  };
}

async function stopBrowserVnc(
  record: SessionRecord,
  browserGone: boolean,
  registryEnv: EnvLike,
  failures: Error[],
): Promise<void> {
  const desktop = record.desktop;
  if (desktop === undefined) return;
  if (!browserGone) {
    const leaseVncPid = (await readHumanLease(record.id, registryEnv).catch(() => undefined))?.vncPid;
    if (desktop.vncPid !== undefined || leaseVncPid !== undefined) {
      failures.push(new Error(`Refusing to stop x11vnc for ${record.id}: Chrome process group is not confirmed gone`));
    }
    return;
  }
  try {
    await stopOwnedSessionVnc(record.id, desktop, registryEnv);
  } catch (error) {
    failures.push(asError(error));
  }
}

async function stopBrowserDisplay(
  record: SessionRecord,
  browserGone: boolean,
  failures: Error[],
): Promise<void> {
  const pid = record.desktop?.xvfbPid;
  if (pid === undefined) return;
  if (!browserGone) {
    failures.push(new Error(`Refusing to stop Xvfb for ${record.id}: Chrome process group is not confirmed gone`));
    return;
  }
  const startTicks = record.desktop?.xvfbStartTimeTicks;
  if (startTicks === undefined) {
    if (isPidAlive(pid)) {
      failures.push(new Error(`Refusing to stop Xvfb (pid ${pid}): process identity is unavailable`));
    }
    return;
  }
  const stopped = await stopBrowserGroup({ pid, startTicks });
  if (!stopped.gone) {
    failures.push(stopped.error ?? new Error(`Xvfb process group (pid ${pid}) could not be verified as gone`));
  }
}

async function requireBrowserSession(id: string, env: EnvLike): Promise<SessionRecord> {
  const record = await getSession(id, env);
  if (record === undefined) throw new Error(`Browser session not found: ${id}`);
  if (record.type !== "browser") throw new Error(`Session ${id} is not a browser session`);
  return record;
}

function namedProfile(record: SessionRecord): string | undefined {
  const name = record.browser?.profileName ?? record.meta?.browserProfile;
  return typeof name === "string" ? name : undefined;
}

async function removeStoppedBrowserRuntime(
  record: SessionRecord,
  registryEnv: EnvLike,
  gone: boolean,
): Promise<Error[]> {
  const sessionDir = browserSessionLogDir(record.id, registryEnv);
  const layout = browserRuntimeLayout(sessionDir);
  const named = record.browser?.profileMode === "named" || namedProfile(record) !== undefined;
  const profileDir = named ? layout.profileDir : record.browser?.profileDir ?? layout.profileDir;
  if (!await isProfileConfined(sessionDir, profileDir)) {
    return [new Error(`Refusing to delete profile outside the session directory: ${profileDir}`)];
  }
  if (!gone) {
    return [new Error(`Refusing to delete profile for ${record.id}: Chrome process group is still alive`)];
  }
  return removeRuntimeData(layout, profileDir);
}

/**
 * Destroy a browser session: kill the verified Chrome process group and confirm
 * it is dead, stop lazy VNC before the private Xvfb, then delete the ephemeral
 * profile. The profile is removed only after the group is confirmed gone, so
 * no live Chrome can recreate files after deletion. Cleanup failures aggregate
 * into one error
 * and leave the record in `error` state for inspection.
 */
export async function teardownBrowserSession(
  id: string,
  registryEnv: EnvLike,
  finalize: LocalSessionTeardownFinalizer,
  options: SessionTeardownOptions = {},
): Promise<void> {
  await requireBrowserSession(id, registryEnv);

  await withSessionVncLock(id, registryEnv, async () => {
    try {
      await stopSessionAgentInput(id, registryEnv, options.inputDrainTimeoutMs, options.signal);
      const record = await requireBrowserSession(id, registryEnv);

      options.signal?.throwIfAborted();
      const failures: Error[] = [];
      const browser = record.browser;
      await closeNamedProfileBrowser(record, registryEnv, options.signal);
      const { gone, error: groupError } = await stopBrowserGroup(
        browser === undefined
          ? undefined
          : {
              pid: browser.browserPid,
              startTicks: browser.browserStartTimeTicks,
            },
      );
      if (groupError !== undefined) {
        failures.push(groupError);
      } else if (!gone) {
        failures.push(
          new Error(
            `Chrome process group (pid ${browser?.browserPid ?? "unknown"}) could not be verified as gone`,
          ),
        );
      }

      failures.push(...await stopSessionViewer(id, record.desktop, registryEnv));
      await stopBrowserVnc(record, gone, registryEnv, failures);
      await stopBrowserDisplay(record, gone, failures);

      failures.push(...await removeStoppedBrowserRuntime(record, registryEnv, gone));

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
          `Failed to fully destroy browser session ${id}`,
        );
      }
      try {
        await retainSessionLogs(record, registryEnv);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to retain logs of session ${record.id}: ${message}`, { cause: error });
      }
      const profileName = namedProfile(record);
      if (profileName !== undefined) await releaseBrowserProfile(profileName, id, registryEnv);
      await finalize();
    } catch (error) {
      await markSessionCleanupPendingIfInputClosed(id, registryEnv).catch(() => {});
      throw error;
    }
  }, options);
}

export async function destroyBrowserSession(
  id: string,
  registryEnv: EnvLike = process.env,
  options: SessionTeardownOptions = {},
): Promise<void> {
  await teardownBrowserSession(
    id,
    registryEnv,
    () => destroySessionRecord(id, registryEnv),
    { ...options, inputDrainTimeoutMs: options.inputDrainTimeoutMs ?? SESSION_DESTROY_DRAIN_TIMEOUT_MS },
  );
}
