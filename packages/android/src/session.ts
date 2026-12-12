import path from "node:path";
import {
  createSession,
  destroySessionRecord,
  retainSessionLogs,
  getSession,
  identityIsAlive,
  isPidAlive,
  reapDeadRunningSessions,
  REAPER_CLEANUP_PENDING_META_KEY,
  sessionDataDir,
  updateSession,
  withSessionVncLock,
  type AndroidSessionInfo,
  type EnvLike,
  type LocalSessionTeardownFinalizer,
  type SessionRecord,
  type SessionVncLockOptions,
} from "@pickforge/lab-core";
import { listDevices, resolveAdb } from "./adb.js";
import { DEFAULT_AVD_NAME } from "./avd.js";
import {
  ANDROID_BACKEND_META_KEY,
  selectAndroidBackend,
  type AndroidBackendChoice,
  type AndroidBackendName,
  type AndroidBackendSelection,
} from "./backend.js";
import { startFailureRecord, type EmulatorBootMode } from "./diagnostics.js";
import {
  applyDeviceStateChange,
  DeviceStateMutationError,
  hasDeviceStateDefaults,
  isDeviceStateDefaults,
  isEmulatorSerial,
  mergeDefaultsRecords,
  resetDeviceState,
  type ApplyDeviceStateResult,
  type DeviceStateChange,
  type DeviceStateDefaults,
  type ResetDeviceStateResult,
} from "./device-controls.js";
import { startEmulator, stopEmulator, waitForBoot } from "./emulator.js";
import {
  GenymotionStartError,
  startGenymotionDevice,
  stopGenymotionDevice,
  type GenymotionPartialOwnership,
} from "./genymotion.js";

/** Session record `meta` key that keeps the last emulator start diagnostics. */
export const ANDROID_START_FAILURE_META_KEY = "androidStartFailure";
/** Session record `meta` key for the Genymotion device UUID that the player names. */
export const GENYMOTION_UUID_META_KEY = "genymotionUuid";
/** Session record `meta` key storing pre-mutation device defaults for teardown reset. */
export const ANDROID_DEVICE_DEFAULTS_META_KEY = "androidDeviceDefaults";

export interface CreateAndroidSessionOptions {
  projectDir: string;
  /** Human-readable activity title, already parsed. */
  title?: string;
  avdName?: string;
  registryEnv?: EnvLike;
  env?: EnvLike;
  sdk?: string | null;
  headless?: boolean;
  port?: number;
  /** Skip the AVD's saved state (emulator `-no-snapshot-load`). */
  coldBoot?: boolean;
  /** Share the AVD with another running emulator (emulator `-read-only`). */
  readOnly?: boolean;
  /** `auto` (default) prefers a ready Genymotion device, else the AVD. */
  backend?: AndroidBackendSelection;
  /**
   * The project config `android.backend`. It applies below `backend` and
   * BRONTES_ANDROID_BACKEND.
   */
  configBackend?: unknown;
  /** Genymotion device to start; otherwise the first stopped device by name. */
  genymotionDevice?: string;
  bootTimeoutMs?: number;
  bootPollIntervalMs?: number;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
}

export interface AndroidSessionHandle {
  id: string;
  backend: AndroidBackendName;
  /** The AVD name, or the Genymotion device name. */
  avdName: string;
  serial: string;
  consolePort: number;
  emulatorPid: number;
  logPath: string;
  logDir: string;
  bootMode: EmulatorBootMode;
  readOnly: boolean;
}

export interface AndroidSessionStatus {
  record: SessionRecord;
  emulatorAlive: boolean;
  deviceState: string | null;
}

export interface AndroidSessionOpOptions {
  sdk?: string | null;
  env?: EnvLike;
  timeoutMs?: number;
}

export function androidSessionLogDir(
  id: string,
  registryEnv: EnvLike = process.env,
): string {
  return sessionDataDir(id, registryEnv);
}

interface StartedDevice {
  backend: AndroidBackendName;
  deviceName: string;
  serial: string;
  pid: number;
  startTicks?: number;
  uuid?: string;
  consolePort: number;
  logPath: string;
  bootMode: EmulatorBootMode;
  readOnly: boolean;
  stop: () => Promise<boolean>;
}

/** A device the failed start still owns, and whether it is already stopped. */
interface LeftoverDevice {
  gone: boolean;
  info?: AndroidSessionInfo;
  uuid?: string;
}

async function leftoverDevice(
  avdName: string,
  started: StartedDevice | undefined,
  error: unknown,
): Promise<LeftoverDevice> {
  if (started !== undefined) {
    return {
      gone: await started.stop().catch(() => false),
      info: {
        avdName,
        serial: started.serial,
        emulatorPid: started.pid,
        consolePort: started.consolePort,
        ...(started.startTicks === undefined ? {} : { emulatorStartTimeTicks: started.startTicks }),
      },
      ...(started.uuid === undefined ? {} : { uuid: started.uuid }),
    };
  }
  // The Genymotion start already tried its rollback; keep what it still owns.
  const owned: GenymotionPartialOwnership | undefined =
    error instanceof GenymotionStartError ? error.ownership : undefined;
  if (owned === undefined) return { gone: true };
  return {
    gone: false,
    info: {
      avdName: owned.deviceName,
      ...(owned.serial === undefined ? {} : { serial: owned.serial, consolePort: adbPortOf(owned.serial) }),
      ...(owned.pid === undefined ? {} : { emulatorPid: owned.pid }),
      ...(owned.startTicks === undefined ? {} : { emulatorStartTimeTicks: owned.startTicks }),
    },
    ...(owned.uuid === undefined ? {} : { uuid: owned.uuid }),
  };
}

async function recordStartFailure(
  record: SessionRecord,
  avdName: string,
  started: StartedDevice | undefined,
  error: unknown,
  registryEnv: EnvLike,
): Promise<void> {
  const leftover = await leftoverDevice(avdName, started, error);
  const meta: Record<string, unknown> = { ...record.meta };
  delete meta[REAPER_CLEANUP_PENDING_META_KEY];
  const failure = startFailureRecord(error);
  if (failure !== undefined) {
    meta[ANDROID_START_FAILURE_META_KEY] = failure;
  }
  const patch: Partial<SessionRecord> = { status: "error", meta };
  if (!leftover.gone) {
    meta[REAPER_CLEANUP_PENDING_META_KEY] = true;
    if (leftover.info !== undefined) patch.android = leftover.info;
    if (leftover.uuid !== undefined) meta[GENYMOTION_UUID_META_KEY] = leftover.uuid;
  }
  await updateSession(record.id, patch, registryEnv).catch(() => {});
}

function adbPortOf(serial: string): number {
  const port = Number(serial.slice(serial.lastIndexOf(":") + 1));
  return Number.isInteger(port) && port > 0 ? port : 0;
}

async function startAvdDevice(
  avdName: string,
  logDir: string,
  opts: CreateAndroidSessionOptions,
  registryEnv: EnvLike,
): Promise<StartedDevice> {
  const emulator = await startEmulator({
    avdName,
    sdk: opts.sdk,
    headless: opts.headless,
    port: opts.port,
    coldBoot: opts.coldBoot,
    readOnly: opts.readOnly === true,
    logDir,
    env: opts.env,
    registryEnv,
    bootTimeoutMs: opts.bootTimeoutMs,
    bootPollIntervalMs: opts.bootPollIntervalMs,
    onProgress: opts.onProgress,
    signal: opts.signal,
  });
  return {
    backend: "avd",
    deviceName: avdName,
    serial: emulator.serial,
    pid: emulator.pid,
    consolePort: emulator.consolePort,
    logPath: emulator.logPath,
    bootMode: emulator.bootMode,
    readOnly: opts.readOnly === true,
    stop: () =>
      stopEmulator({
        serial: emulator.serial,
        pid: emulator.pid,
        sdk: opts.sdk,
        env: opts.env,
        registryEnv,
      }),
  };
}

async function startGenymotionBackend(
  deviceName: string,
  gmtool: string,
  logDir: string,
  opts: CreateAndroidSessionOptions,
): Promise<StartedDevice> {
  const logPath = path.join(logDir, "genymotion.log");
  opts.onProgress?.(`starting Genymotion device "${deviceName}"`);
  const device = await startGenymotionDevice({
    deviceName,
    gmtool,
    logPath,
    sdk: opts.sdk,
    env: opts.env,
    timeoutMs: opts.bootTimeoutMs,
    signal: opts.signal,
  });
  return {
    backend: "genymotion",
    deviceName,
    serial: device.serial,
    pid: device.pid,
    ...(device.startTicks === undefined ? {} : { startTicks: device.startTicks }),
    ...(device.uuid === undefined ? {} : { uuid: device.uuid }),
    consolePort: adbPortOf(device.serial),
    logPath,
    bootMode: "unknown",
    readOnly: false,
    stop: () =>
      stopGenymotionDevice({
        deviceName,
        gmtool,
        serial: device.serial,
        pid: device.pid,
        startTicks: device.startTicks,
        uuid: device.uuid,
        sdk: opts.sdk,
        env: opts.env,
      }),
  };
}

async function waitForGenymotionBoot(
  started: StartedDevice,
  opts: CreateAndroidSessionOptions,
): Promise<void> {
  await waitForBoot({
    serial: started.serial,
    adbPath: resolveAdb({ sdk: opts.sdk, env: opts.env }),
    env: opts.env,
    timeoutMs: opts.bootTimeoutMs,
    pollIntervalMs: opts.bootPollIntervalMs,
    isEmulatorAlive: () => identityIsAlive(started.pid, started.startTicks),
    logPath: started.logPath,
    avdName: started.deviceName,
    onProgress: opts.onProgress,
    signal: opts.signal,
  });
}

function sessionInfo(started: StartedDevice): AndroidSessionInfo {
  return {
    avdName: started.deviceName,
    serial: started.serial,
    emulatorPid: started.pid,
    ...(started.startTicks === undefined ? {} : { emulatorStartTimeTicks: started.startTicks }),
    consolePort: started.consolePort,
    bootMode: started.bootMode,
    readOnly: started.readOnly,
  };
}

function sessionHandle(id: string, logDir: string, started: StartedDevice): AndroidSessionHandle {
  return {
    id,
    backend: started.backend,
    avdName: started.deviceName,
    serial: started.serial,
    consolePort: started.consolePort,
    emulatorPid: started.pid,
    logPath: started.logPath,
    logDir,
    bootMode: started.bootMode,
    readOnly: started.readOnly,
  };
}

function reapStaleSessions(opts: CreateAndroidSessionOptions, registryEnv: EnvLike): Promise<unknown> {
  return reapDeadRunningSessions(registryEnv, {
    android: {
      teardown: (id, finalize, options) =>
        teardownAndroidSession(
          id,
          registryEnv,
          { sdk: opts.sdk, env: opts.env },
          finalize,
          options,
        ),
    },
  });
}

function chooseBackend(
  opts: CreateAndroidSessionOptions,
  registryEnv: EnvLike,
): Promise<AndroidBackendChoice> {
  return selectAndroidBackend({
    backend: opts.backend,
    configBackend: opts.configBackend,
    reservationEnv: registryEnv,
    genymotionDevice: opts.genymotionDevice,
    avdOnlyOptions: opts.readOnly === true || opts.port !== undefined,
    env: opts.env,
    signal: opts.signal,
  });
}

export async function createAndroidSession(
  opts: CreateAndroidSessionOptions,
): Promise<AndroidSessionHandle> {
  const registryEnv = opts.registryEnv ?? process.env;
  await reapStaleSessions(opts, registryEnv);
  const choice = await chooseBackend(opts, registryEnv);
  try {
    return await createWithBackend(choice, opts, registryEnv);
  } finally {
    // The record now owns the device, or the start failed; either way the
    // device is no longer free to select.
    if (choice.backend === "genymotion") choice.reservation?.release();
  }
}

async function createWithBackend(
  choice: AndroidBackendChoice,
  opts: CreateAndroidSessionOptions,
  registryEnv: EnvLike,
): Promise<AndroidSessionHandle> {
  opts.onProgress?.(`android backend: ${choice.backend} (${choice.reason})`);
  const avdName =
    choice.backend === "genymotion" ? choice.deviceName : (opts.avdName ?? DEFAULT_AVD_NAME);
  const record = await createSession(
    {
      type: "android",
      projectDir: opts.projectDir,
      android: { avdName },
      meta: { [ANDROID_BACKEND_META_KEY]: choice.backend },
      ...(opts.title === undefined ? {} : { title: opts.title }),
    },
    registryEnv,
  );
  const logDir = androidSessionLogDir(record.id, registryEnv);

  let started: StartedDevice | undefined;
  try {
    if (choice.backend === "genymotion") {
      started = await startGenymotionBackend(choice.deviceName, choice.gmtool, logDir, opts);
      await waitForGenymotionBoot(started, opts);
    } else {
      started = await startAvdDevice(avdName, logDir, opts, registryEnv);
    }
    const meta =
      started.uuid === undefined ? {} : { meta: { ...record.meta, [GENYMOTION_UUID_META_KEY]: started.uuid } };
    await updateSession(record.id, { status: "running", android: sessionInfo(started), ...meta }, registryEnv);
    return sessionHandle(record.id, logDir, started);
  } catch (error) {
    await recordStartFailure(record, avdName, started, error, registryEnv);
    throw error;
  }
}

async function retainAndroidOnlyLogs(record: SessionRecord, env: EnvLike): Promise<void> {
  // Shared retention belongs to the desktop leg, after its input drain.
  if (record.type !== "desktop+android" && record.desktop === undefined) {
    await retainSessionLogs(record, env);
  }
}

/** The backend a record runs on; records from before backends are AVD. */
export function androidSessionBackend(record: SessionRecord): AndroidBackendName {
  return record.meta?.[ANDROID_BACKEND_META_KEY] === "genymotion" ? "genymotion" : "avd";
}

function stopRecordedDevice(
  record: SessionRecord,
  registryEnv: EnvLike,
  opts: AndroidSessionOpOptions,
): Promise<boolean> {
  const android = record.android;
  const target = {
    serial: android?.serial,
    pid: android?.emulatorPid,
    sdk: opts.sdk,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
  };
  if (androidSessionBackend(record) === "genymotion") {
    const uuid = record.meta?.[GENYMOTION_UUID_META_KEY];
    return stopGenymotionDevice({
      ...target,
      deviceName: android?.avdName,
      startTicks: android?.emulatorStartTimeTicks,
      uuid: typeof uuid === "string" ? uuid : undefined,
    });
  }
  return stopEmulator({ ...target, registryEnv });
}

/** Whether the record points at a device that teardown must stop. */
function hasRecordedDevice(record: SessionRecord): boolean {
  const android = record.android;
  if (android?.emulatorPid !== undefined || android?.serial !== undefined) return true;
  // A Genymotion start whose rollback failed may know only the device name.
  return (
    androidSessionBackend(record) === "genymotion" &&
    record.status === "error" &&
    record.meta?.[REAPER_CLEANUP_PENDING_META_KEY] === true
  );
}

/** Read any recorded pre-mutation device state defaults for an Android session. */
export async function getAndroidSessionDeviceDefaults(
  id: string,
  registryEnv: EnvLike = process.env,
): Promise<DeviceStateDefaults | undefined> {
  const record = await getSession(id, registryEnv);
  const raw = record?.meta?.[ANDROID_DEVICE_DEFAULTS_META_KEY];
  return isDeviceStateDefaults(raw) && hasDeviceStateDefaults(raw) ? raw : undefined;
}

/**
 * Persist original pre-mutation device defaults on the session record so both
 * explicit reset and session teardown restore the AVD before quickboot save.
 */
export async function recordAndroidSessionDeviceDefaults(
  id: string,
  defaults: DeviceStateDefaults,
  registryEnv: EnvLike = process.env,
): Promise<DeviceStateDefaults | undefined> {
  if (!hasDeviceStateDefaults(defaults)) return undefined;
  const record = await getSession(id, registryEnv);
  if (record === undefined) return undefined;
  const raw = record.meta?.[ANDROID_DEVICE_DEFAULTS_META_KEY];
  const existing = isDeviceStateDefaults(raw) ? raw : undefined;
  const merged = mergeDefaultsRecords(existing, defaults);
  await updateSession(
    id,
    { meta: { ...record.meta, [ANDROID_DEVICE_DEFAULTS_META_KEY]: merged } },
    registryEnv,
  );
  return merged;
}

/** Clear recorded device defaults once the session has been explicitly reset. */
export async function clearAndroidSessionDeviceDefaults(
  id: string,
  registryEnv: EnvLike = process.env,
): Promise<void> {
  const record = await getSession(id, registryEnv);
  if (record === undefined || record.meta?.[ANDROID_DEVICE_DEFAULTS_META_KEY] === undefined) {
    return;
  }
  const meta = { ...record.meta };
  delete meta[ANDROID_DEVICE_DEFAULTS_META_KEY];
  await updateSession(id, { meta }, registryEnv);
}

async function restoreSessionDefaultsMeta(
  id: string,
  previous: DeviceStateDefaults | undefined,
  registryEnv: EnvLike,
): Promise<void> {
  const latest = await getSession(id, registryEnv);
  if (latest === undefined) return;
  const meta = { ...latest.meta };
  if (previous === undefined) {
    delete meta[ANDROID_DEVICE_DEFAULTS_META_KEY];
  } else {
    meta[ANDROID_DEVICE_DEFAULTS_META_KEY] = previous;
  }
  await updateSession(id, { meta }, registryEnv);
}

export interface SessionDeviceStateOptions extends AndroidSessionOpOptions {
  settleTimeoutMs?: number;
  pollIntervalMs?: number;
  lockOptions?: SessionVncLockOptions;
}

/**
 * Serialize a device-state mutation against concurrent mutations, resets, and
 * session teardown, persisting pre-mutation defaults before the first `adb emu`
 * write.
 */
export async function mutateAndroidSessionDeviceState(
  id: string,
  change: DeviceStateChange,
  registryEnv: EnvLike = process.env,
  opts: SessionDeviceStateOptions = {},
): Promise<ApplyDeviceStateResult> {
  return withSessionVncLock(
    id,
    registryEnv,
    async () => {
      const record = await getSession(id, registryEnv);
      if (record === undefined) {
        throw new Error(`Android session not found: ${id}`);
      }
      const serial = record.android?.serial;
      if (serial === undefined) {
        throw new Error(`Session ${id} has no device serial recorded`);
      }
      const raw = record.meta?.[ANDROID_DEVICE_DEFAULTS_META_KEY];
      const existing =
        isDeviceStateDefaults(raw) && hasDeviceStateDefaults(raw) ? raw : undefined;
      let persisted = false;
      try {
        return await applyDeviceStateChange({
          serial,
          avdName: record.android?.avdName,
          sdk: opts.sdk,
          env: opts.env,
          timeoutMs: opts.timeoutMs,
          settleTimeoutMs: opts.settleTimeoutMs,
          pollIntervalMs: opts.pollIntervalMs,
          change,
          onBeforeMutate: async (_before, defaults) => {
            const merged = mergeDefaultsRecords(existing, defaults);
            if (hasDeviceStateDefaults(merged)) {
              await updateSession(
                id,
                { meta: { ...record.meta, [ANDROID_DEVICE_DEFAULTS_META_KEY]: merged } },
                registryEnv,
              );
              persisted = true;
            }
          },
        });
      } catch (error) {
        const rollbackFailed =
          error instanceof DeviceStateMutationError && !error.rolledBack;
        if (persisted && !rollbackFailed) {
          await restoreSessionDefaultsMeta(id, existing, registryEnv).catch(() => {});
        }
        throw error;
      }
    },
    opts.lockOptions,
  );
}

/**
 * Serialize a device-state reset against concurrent mutations and session
 * teardown, clearing recorded defaults only after the reset settles.
 */
export async function resetAndroidSessionDeviceState(
  id: string,
  registryEnv: EnvLike = process.env,
  opts: SessionDeviceStateOptions = {},
): Promise<ResetDeviceStateResult> {
  return withSessionVncLock(
    id,
    registryEnv,
    async () => {
      const record = await getSession(id, registryEnv);
      if (record === undefined) {
        throw new Error(`Android session not found: ${id}`);
      }
      const serial = record.android?.serial;
      if (serial === undefined) {
        throw new Error(`Session ${id} has no device serial recorded`);
      }
      const raw = record.meta?.[ANDROID_DEVICE_DEFAULTS_META_KEY];
      const defaults =
        isDeviceStateDefaults(raw) && hasDeviceStateDefaults(raw) ? raw : undefined;
      const result = await resetDeviceState({
        serial,
        avdName: record.android?.avdName,
        sdk: opts.sdk,
        env: opts.env,
        timeoutMs: opts.timeoutMs,
        settleTimeoutMs: opts.settleTimeoutMs,
        pollIntervalMs: opts.pollIntervalMs,
        defaults,
      });
      await clearAndroidSessionDeviceDefaults(id, registryEnv);
      return result;
    },
    opts.lockOptions,
  );
}

function pendingResetTarget(record: SessionRecord):
  | { serial: string; avdName?: string; readOnly: boolean; defaults: DeviceStateDefaults }
  | undefined {
  if (androidSessionBackend(record) !== "avd") return undefined;
  const android = record.android;
  const serial = android?.serial;
  if (serial === undefined || !isEmulatorSerial(serial)) return undefined;
  const raw = record.meta?.[ANDROID_DEVICE_DEFAULTS_META_KEY];
  if (!isDeviceStateDefaults(raw) || !hasDeviceStateDefaults(raw)) return undefined;
  // A dead emulator cannot save a quickboot snapshot, so skip reset.
  if (android?.emulatorPid !== undefined && !isPidAlive(android.emulatorPid)) {
    return undefined;
  }
  return {
    serial,
    avdName: android?.avdName,
    readOnly: android?.readOnly === true,
    defaults: raw,
  };
}

async function resetBeforeStop(
  record: SessionRecord,
  registryEnv: EnvLike,
  opts: AndroidSessionOpOptions,
): Promise<void> {
  const target = pendingResetTarget(record);
  if (target === undefined) return;
  try {
    await resetDeviceState({
      serial: target.serial,
      avdName: target.avdName,
      sdk: opts.sdk,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      defaults: target.defaults,
    });
  } catch (error) {
    // A read-only emulator never writes quickboot snapshots; do not block stop.
    if (target.readOnly) return;
    await updateSession(
      record.id,
      {
        status: "error",
        meta: {
          ...record.meta,
          [REAPER_CLEANUP_PENDING_META_KEY]: true,
        },
      },
      registryEnv,
    ).catch(() => {});
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to reset device state of android session ${record.id} ` +
        `before stop (preserving session to avoid saving mutated quickboot state): ${message}`,
      { cause: error },
    );
  }
}

async function stopAndroidEmulator(
  record: SessionRecord,
  registryEnv: EnvLike,
  opts: AndroidSessionOpOptions,
): Promise<void> {
  const id = record.id;
  const android = record.android;
  if (hasRecordedDevice(record)) {
    await resetBeforeStop(record, registryEnv, opts);
    let stopped: boolean;
    let failure: Error | undefined;
    try {
      stopped = await stopRecordedDevice(record, registryEnv, opts);
    } catch (error) {
      stopped = false;
      failure = error instanceof Error ? error : new Error(String(error));
    }
    if (!stopped) {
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
      throw new Error(
        `Failed to stop emulator of android session ${id} ` +
          `(serial ${android?.serial ?? "unknown"}, pid ${android?.emulatorPid ?? "unknown"})` +
          (failure !== undefined ? `: ${failure.message}` : ""),
      );
    }
  }
}

async function stopAndRetainAndroid(
  record: SessionRecord,
  registryEnv: EnvLike,
  opts: AndroidSessionOpOptions,
): Promise<void> {
  await stopAndroidEmulator(record, registryEnv, opts);
  try {
    await retainAndroidOnlyLogs(record, registryEnv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to retain logs of session ${record.id}: ${message}`, { cause: error });
  }
}

export async function teardownAndroidSession(
  id: string,
  registryEnv: EnvLike,
  opts: AndroidSessionOpOptions,
  finalize: LocalSessionTeardownFinalizer,
  options: SessionVncLockOptions = {},
): Promise<void> {
  const record = await getSession(id, registryEnv);
  if (record === undefined) {
    throw new Error(`Android session not found: ${id}`);
  }
  if (record.type !== "android" && record.type !== "desktop+android") {
    throw new Error(`Session ${id} is not an Android session`);
  }
  if (record.type !== "android" || record.desktop !== undefined) {
    // A desktop+android record runs this leg as the desktop teardown's
    // finalize, which already holds the session lock. The lock is not reentrant.
    await stopAndRetainAndroid(record, registryEnv, opts);
    await finalize();
    return;
  }
  // The session lock serializes overlapping teardowns, such as a reaper and
  // an explicit destroy, as desktop teardown does.
  await withSessionVncLock(id, registryEnv, async () => {
    const current = await getSession(id, registryEnv);
    if (current === undefined) {
      throw new Error(`Android session not found: ${id}`);
    }
    await stopAndRetainAndroid(current, registryEnv, opts);
    await finalize();
  }, options);
}

export async function destroyAndroidSession(
  id: string,
  registryEnv: EnvLike = process.env,
  opts: AndroidSessionOpOptions = {},
  options: SessionVncLockOptions = {},
): Promise<void> {
  await teardownAndroidSession(
    id,
    registryEnv,
    opts,
    () => destroySessionRecord(id, registryEnv),
    options,
  );
}

export async function getAndroidSessionStatus(
  id: string,
  registryEnv: EnvLike = process.env,
  opts: AndroidSessionOpOptions = {},
): Promise<AndroidSessionStatus> {
  const record = await getSession(id, registryEnv);
  if (record === undefined) {
    throw new Error(`Android session not found: ${id}`);
  }
  const android = record.android;
  const emulatorAlive =
    android?.emulatorPid !== undefined && isPidAlive(android.emulatorPid);

  let deviceState: string | null = null;
  if (android?.serial !== undefined) {
    try {
      const devices = await listDevices(opts);
      deviceState =
        devices.find((device) => device.serial === android.serial)?.state ??
        null;
    } catch {
      deviceState = null;
    }
  }

  return { record, emulatorAlive, deviceState };
}
