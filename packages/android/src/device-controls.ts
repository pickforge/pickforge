import fs from "node:fs";
import path from "node:path";
import { runCommand, type EnvLike } from "@pickforge/lab-core";
import { assertSerial, buildDensityArgs, resolveAdb } from "./adb.js";
import { avdDataDir } from "./avd.js";
import { parseWmDensity } from "./ui-tree.js";
import { sleep } from "./util.js";

export const FOLD_ACTIONS = ["folded", "unfolded"] as const;
export type FoldAction = (typeof FOLD_ACTIONS)[number];

export const DEVICE_POSTURES = [
  "closed",
  "half-opened",
  "opened",
  "flipped",
  "tent",
] as const;
export type DevicePosture = (typeof DEVICE_POSTURES)[number];

export const DISPLAY_PRESETS = [
  "phone",
  "unfolded",
  "tablet",
  "desktop",
] as const;
export type DisplayPreset = (typeof DISPLAY_PRESETS)[number];

export const ROTATION_DEGREES = [0, 90, 180, 270] as const;
export type RotationDegrees = (typeof ROTATION_DEGREES)[number];

const POSTURE_IDS: Readonly<Record<DevicePosture, number>> = {
  closed: 1,
  "half-opened": 2,
  opened: 3,
  flipped: 4,
  tent: 5,
};

const DISPLAY_PRESET_IDS: Readonly<Record<DisplayPreset, number>> = {
  phone: 0,
  unfolded: 1,
  tablet: 2,
  desktop: 3,
};

const PRESET_BY_ID: Readonly<Record<number, DisplayPreset>> = {
  0: "phone",
  1: "unfolded",
  2: "tablet",
  3: "desktop",
};

const EMULATOR_SERIAL_RE = /^emulator-\d+$/;
const EMU_KO_LINE_RE = /^\s*KO(?::|\s|$)(.*)$/im;
const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 1_500;
const DEFAULT_SETTLE_POLL_MS = 150;
const MAX_ROTATE_STEPS = 4;

export interface DeviceDisplayState {
  width: number | null;
  height: number | null;
  physicalWidth: number | null;
  physicalHeight: number | null;
  density: number | null;
  rotation: RotationDegrees | null;
  deviceState: string | null;
  displayPreset: DisplayPreset | null;
}

export interface DeviceStateDefaults {
  posture?: DevicePosture;
  fold?: FoldAction;
  displayPreset?: DisplayPreset;
  rotation?: RotationDegrees;
}

export interface DeviceStateChange {
  fold?: FoldAction;
  posture?: DevicePosture;
  displayPreset?: DisplayPreset;
  rotation?: RotationDegrees;
  rotate?: boolean;
}

export interface ResizablePresetGeometry {
  preset: DisplayPreset;
  shortSide: number;
  longSide: number;
  density: number;
}

export interface DeviceControlTargetOptions {
  serial: string;
  avdName?: string;
  sdk?: string | null;
  env?: EnvLike;
  timeoutMs?: number;
}

export interface ApplyDeviceStateOptions extends DeviceControlTargetOptions {
  change: DeviceStateChange;
  settleTimeoutMs?: number;
  pollIntervalMs?: number;
  /**
   * Invoked after preflight validation and before the first `adb emu` write,
   * so session callers can persist defaults before any guest mutation occurs.
   */
  onBeforeMutate?: (
    before: DeviceDisplayState,
    defaults: DeviceStateDefaults,
  ) => Promise<void>;
}

export interface ApplyDeviceStateResult {
  before: DeviceDisplayState;
  after: DeviceDisplayState;
  defaults: DeviceStateDefaults;
}

export interface ResetDeviceStateOptions extends DeviceControlTargetOptions {
  defaults?: DeviceStateDefaults;
  settleTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface ResetDeviceStateResult {
  restored: string[];
  state: DeviceDisplayState;
}

export class UnsupportedDeviceControlError extends Error {
  readonly control: string;
  readonly serial: string;
  readonly reason: string;

  constructor(control: string, serial: string, reason: string) {
    super(
      `Unsupported Android device control "${control}" on ${serial}: ${reason}`,
    );
    this.name = "UnsupportedDeviceControlError";
    this.control = control;
    this.serial = serial;
    this.reason = reason;
  }
}

export class DeviceStateMutationError extends Error {
  readonly rolledBack: boolean;

  constructor(message: string, rolledBack: boolean, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DeviceStateMutationError";
    this.rolledBack = rolledBack;
  }
}

export function isEmulatorSerial(serial: string): boolean {
  return EMULATOR_SERIAL_RE.test(serial);
}

export function assertEmulatorSerial(serial: string, control: string): void {
  assertSerial(serial);
  if (!isEmulatorSerial(serial)) {
    throw new UnsupportedDeviceControlError(
      control,
      serial,
      "emulator console controls require an Android AVD emulator serial (emulator-<port>)",
    );
  }
}

export function buildEmuFoldArgs(serial: string): string[] {
  assertEmulatorSerial(serial, "fold");
  return ["-s", serial, "emu", "fold"];
}

export function buildEmuUnfoldArgs(serial: string): string[] {
  assertEmulatorSerial(serial, "unfold");
  return ["-s", serial, "emu", "unfold"];
}

export function buildEmuPostureArgs(
  serial: string,
  posture: DevicePosture,
): string[] {
  assertEmulatorSerial(serial, "posture");
  const id = POSTURE_IDS[posture];
  if (id === undefined) {
    throw new Error(
      `Invalid posture "${String(posture)}": expected one of ${DEVICE_POSTURES.join(", ")}`,
    );
  }
  return ["-s", serial, "emu", "posture", String(id)];
}

export function buildEmuResizeDisplayArgs(
  serial: string,
  preset: DisplayPreset,
): string[] {
  assertEmulatorSerial(serial, "displayPreset");
  const id = DISPLAY_PRESET_IDS[preset];
  if (id === undefined) {
    throw new Error(
      `Invalid displayPreset "${String(preset)}": expected one of ${DISPLAY_PRESETS.join(", ")}`,
    );
  }
  return ["-s", serial, "emu", "resize-display", String(id)];
}

export function buildEmuRotateArgs(serial: string): string[] {
  assertEmulatorSerial(serial, "rotate");
  return ["-s", serial, "emu", "rotate"];
}

export function buildWmSizeArgs(serial: string): string[] {
  assertSerial(serial);
  return ["-s", serial, "shell", "wm", "size"];
}

export function buildDeviceStateArgs(serial: string): string[] {
  assertSerial(serial);
  return ["-s", serial, "shell", "cmd", "device_state", "state"];
}

export function buildWindowDisplaysArgs(serial: string): string[] {
  assertSerial(serial);
  return ["-s", serial, "shell", "dumpsys", "window", "displays"];
}

/**
 * Emulator console commands (`adb emu ...`) often exit with code 0 even when
 * the console rejected the request with a `KO: ...` line.
 */
export function parseEmuConsoleError(
  stdout: string,
  stderr: string,
): string | null {
  const match = EMU_KO_LINE_RE.exec(`${stdout}\n${stderr}`);
  if (match === null) return null;
  const detail = match[1].trim();
  return detail === "" ? "emulator rejected console command" : detail;
}

export interface ParsedWmSize {
  width: number;
  height: number;
  physicalWidth: number;
  physicalHeight: number;
}

function parseSizeLine(
  output: string,
  label: string,
): { width: number; height: number } | null {
  const re = new RegExp(`^\\s*${label}\\s+size:\\s*(\\d+)x(\\d+)`, "im");
  const match = re.exec(output);
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { width, height };
}

export function parseWmSize(output: string): ParsedWmSize | null {
  const physical = parseSizeLine(output, "Physical");
  const override = parseSizeLine(output, "Override");
  const effective = override ?? physical;
  if (effective === null) return null;
  const base = physical ?? effective;
  return {
    width: effective.width,
    height: effective.height,
    physicalWidth: base.width,
    physicalHeight: base.height,
  };
}

function rotationIndexToDegrees(index: number): RotationDegrees | null {
  switch (index) {
    case 0:
      return 0;
    case 1:
      return 90;
    case 2:
      return 180;
    case 3:
      return 270;
    default:
      return null;
  }
}

const DISPLAY_HEADER_RE = /(?:^|\n)\s*Display:\s*mDisplayId=(\d+)\b/gi;

function extractPrimaryDisplayBlock(output: string): string {
  const matches = [...output.matchAll(DISPLAY_HEADER_RE)];
  if (matches.length === 0) return output;
  const primaryIdx = matches.findIndex((entry) => entry[1] === "0");
  if (primaryIdx < 0) return "";
  const start = matches[primaryIdx]!.index ?? 0;
  const next = matches[primaryIdx + 1]?.index;
  return next === undefined ? output.slice(start) : output.slice(start, next);
}

export function parseRotationDegrees(output: string): RotationDegrees | null {
  const scoped = extractPrimaryDisplayBlock(output);
  if (scoped === "") return null;
  const named = /\bmCurrentRotation=ROTATION_(0|90|180|270)\b/i.exec(scoped);
  if (named !== null) {
    return Number(named[1]) as RotationDegrees;
  }
  const numeric =
    /\bmCurrentRotation=([0-3])\b/i.exec(scoped) ??
    /\bSurfaceOrientation:\s*([0-3])\b/i.exec(scoped) ??
    /\brotation\s+([0-3])\b/i.exec(scoped);
  if (numeric !== null) {
    return rotationIndexToDegrees(Number(numeric[1]));
  }
  return null;
}

export function parseDeviceStateOutput(output: string): string | null {
  const committed = /Committed state:\s*\d+:([A-Za-z0-9_-]+)/i.exec(output);
  if (committed !== null) return committed[1].toUpperCase();
  const named = /DeviceState\{[^}]*name='([^']+)'/i.exec(output);
  if (named !== null) return named[1].toUpperCase();
  const simple = /^\s*State:\s*\d+:([A-Za-z0-9_-]+)/im.exec(output);
  if (simple !== null) return simple[1].toUpperCase();
  return null;
}

const STATE_TO_POSTURE: Readonly<Record<string, DevicePosture>> = {
  CLOSED: "closed",
  FOLDED: "closed",
  HALF_OPENED: "half-opened",
  "HALF-OPENED": "half-opened",
  OPENED: "opened",
  UNFOLDED: "opened",
  FLIPPED: "flipped",
  TENT: "tent",
  REAR_DISPLAY: "flipped",
};

export function deviceStateToPosture(
  deviceState: string | null,
): DevicePosture | undefined {
  if (deviceState === null) return undefined;
  return STATE_TO_POSTURE[deviceState.trim().toUpperCase()];
}

const RESIZABLE_CONFIG_ENTRY_RE =
  /([a-z]+)-(\d+)-(\d+)-(\d+)-(\d+)/gi;

/**
 * Parse `hw.resizable.configs` from an AVD's `config.ini` (for example:
 * `phone-0-1080-2400-420, foldable-1-1768-2208-420, tablet-2-1920-1200-240, desktop-3-1920-1080-160`).
 */
export function parseResizableConfigs(
  configIni: string,
): ResizablePresetGeometry[] {
  const line = /^\s*hw\.resizable\.configs\s*=\s*(.+)$/im.exec(configIni);
  if (line === null) return [];
  const geometries: ResizablePresetGeometry[] = [];
  for (const match of line[1].matchAll(RESIZABLE_CONFIG_ENTRY_RE)) {
    const id = Number(match[2]);
    const preset = PRESET_BY_ID[id];
    const width = Number(match[3]);
    const height = Number(match[4]);
    const density = Number(match[5]);
    if (
      preset !== undefined &&
      width > 0 &&
      height > 0 &&
      density > 0
    ) {
      geometries.push({
        preset,
        shortSide: Math.min(width, height),
        longSide: Math.max(width, height),
        density,
      });
    }
  }
  return geometries;
}

export function readAvdResizablePresets(
  avdName: string,
  env: EnvLike = process.env,
): ResizablePresetGeometry[] {
  try {
    const configPath = path.join(avdDataDir(avdName, env), "config.ini");
    return parseResizableConfigs(fs.readFileSync(configPath, "utf8"));
  } catch {
    return [];
  }
}

/** AOSP default Resizable AVD preset geometries (`resizable_display_config.cpp`). */
const RESIZABLE_PRESET_GEOMETRIES: readonly ResizablePresetGeometry[] = [
  { preset: "phone", shortSide: 1080, longSide: 2400, density: 420 },
  { preset: "phone", shortSide: 1080, longSide: 2340, density: 420 },
  { preset: "unfolded", shortSide: 1768, longSide: 2208, density: 420 },
  { preset: "unfolded", shortSide: 1840, longSide: 2208, density: 420 },
  { preset: "tablet", shortSide: 1200, longSide: 1920, density: 240 },
  { preset: "tablet", shortSide: 1200, longSide: 1920, density: 320 },
  { preset: "tablet", shortSide: 1600, longSide: 2560, density: 320 },
  { preset: "desktop", shortSide: 1080, longSide: 1920, density: 160 },
  { preset: "desktop", shortSide: 1080, longSide: 1920, density: 320 },
];

function uniqueMatchingPreset(
  geometries: readonly ResizablePresetGeometry[],
  shortSide: number,
  longSide: number,
  density: number,
): DisplayPreset | null {
  const matched = new Set<DisplayPreset>();
  for (const entry of geometries) {
    if (
      entry.shortSide === shortSide &&
      entry.longSide === longSide &&
      entry.density === density
    ) {
      matched.add(entry.preset);
    }
  }
  return matched.size === 1 ? [...matched][0]! : null;
}

export function inferResizablePreset(
  state: Pick<DeviceDisplayState, "width" | "height" | "density">,
  configuredGeometries: readonly ResizablePresetGeometry[] = [],
): DisplayPreset | null {
  if (state.width === null || state.height === null || state.density === null) {
    return null;
  }
  const shortSide = Math.min(state.width, state.height);
  const longSide = Math.max(state.width, state.height);
  const configuredPresets = new Set(configuredGeometries.map((entry) => entry.preset));
  const effective: ResizablePresetGeometry[] = [
    ...configuredGeometries,
    ...RESIZABLE_PRESET_GEOMETRIES.filter(
      (entry) => !configuredPresets.has(entry.preset),
    ),
  ];
  return uniqueMatchingPreset(effective, shortSide, longSide, state.density);
}

export function rotationStepsClockwise(
  from: RotationDegrees,
  to: RotationDegrees,
): number {
  return ((to - from + 360) % 360) / 90;
}

export function hasDeviceStateDefaults(
  defaults: DeviceStateDefaults | undefined,
): boolean {
  if (defaults === undefined) return false;
  return [
    defaults.posture,
    defaults.fold,
    defaults.displayPreset,
    defaults.rotation,
  ].some((value) => value !== undefined);
}

export function isDeviceStateDefaults(
  value: unknown,
): value is DeviceStateDefaults {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    record.posture !== undefined &&
    !DEVICE_POSTURES.includes(record.posture as DevicePosture)
  ) {
    return false;
  }
  if (
    record.fold !== undefined &&
    !FOLD_ACTIONS.includes(record.fold as FoldAction)
  ) {
    return false;
  }
  if (
    record.displayPreset !== undefined &&
    !DISPLAY_PRESETS.includes(record.displayPreset as DisplayPreset)
  ) {
    return false;
  }
  if (
    record.rotation !== undefined &&
    !ROTATION_DEGREES.includes(record.rotation as RotationDegrees)
  ) {
    return false;
  }
  return true;
}

function defaultFoldOrPosture(
  before: DeviceDisplayState,
): Pick<DeviceStateDefaults, "posture" | "fold"> {
  const posture = deviceStateToPosture(before.deviceState);
  return posture === undefined ? {} : { posture };
}

/**
 * Merge newly captured pre-mutation defaults into an existing baseline without
 * overwriting previously recorded dimensions. Treats `posture` and `fold` as a
 * single hinge baseline so the first recorded representation always wins.
 */
export function mergeDefaultsRecords(
  existing: DeviceStateDefaults | undefined,
  incoming: DeviceStateDefaults,
): DeviceStateDefaults {
  const base = existing ?? {};
  const hasBaseHinge = base.posture !== undefined || base.fold !== undefined;
  const hinge: Pick<DeviceStateDefaults, "posture" | "fold"> = hasBaseHinge
    ? base.posture !== undefined
      ? { posture: base.posture }
      : { fold: base.fold }
    : incoming.posture !== undefined
      ? { posture: incoming.posture }
      : incoming.fold !== undefined
        ? { fold: incoming.fold }
        : {};
  const displayPreset = base.displayPreset ?? incoming.displayPreset;
  const rotation = base.rotation ?? incoming.rotation;
  return {
    ...hinge,
    ...(displayPreset === undefined ? {} : { displayPreset }),
    ...(rotation === undefined ? {} : { rotation }),
  };
}

export function mergeDeviceStateDefaults(
  existing: DeviceStateDefaults | undefined,
  before: DeviceDisplayState,
  change: DeviceStateChange,
): DeviceStateDefaults {
  const incoming: DeviceStateDefaults = {};
  if (change.fold !== undefined || change.posture !== undefined) {
    Object.assign(incoming, defaultFoldOrPosture(before));
  }
  if (change.displayPreset !== undefined && before.displayPreset !== null) {
    incoming.displayPreset = before.displayPreset;
  }
  if (
    (change.rotation !== undefined || change.rotate === true) &&
    before.rotation !== null
  ) {
    incoming.rotation = before.rotation;
  }
  return mergeDefaultsRecords(existing, incoming);
}

async function execAdbControl(
  opts: DeviceControlTargetOptions,
  args: string[],
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  const adb = resolveAdb(opts);
  const result = await runCommand(adb, args, {
    env: opts.env,
    timeoutMs: opts.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
  });
  return {
    ok: result.ok,
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

async function runEmuControl(
  opts: DeviceControlTargetOptions,
  control: string,
  args: string[],
): Promise<void> {
  const result = await execAdbControl(opts, args);
  const ko = parseEmuConsoleError(result.stdout, result.stderr);
  if (ko !== null) {
    throw new UnsupportedDeviceControlError(control, opts.serial, ko);
  }
  if (!result.ok) {
    const detail = (result.stderr || result.stdout).trim() || `exit ${result.code}`;
    throw new Error(`adb emu ${control} failed on ${opts.serial}: ${detail}`);
  }
}

export async function getDeviceDisplayState(
  opts: DeviceControlTargetOptions,
): Promise<DeviceDisplayState> {
  assertSerial(opts.serial);
  const [sizeRes, densityRes, displayRes, stateRes] = await Promise.all([
    execAdbControl(opts, buildWmSizeArgs(opts.serial)),
    execAdbControl(opts, buildDensityArgs(opts.serial)),
    execAdbControl(opts, buildWindowDisplaysArgs(opts.serial)),
    execAdbControl(opts, buildDeviceStateArgs(opts.serial)),
  ]);
  const size = sizeRes.ok ? parseWmSize(sizeRes.stdout) : null;
  const density = densityRes.ok ? parseWmDensity(densityRes.stdout) : null;
  const rotation = displayRes.ok ? parseRotationDegrees(displayRes.stdout) : null;
  const deviceState = stateRes.ok ? parseDeviceStateOutput(stateRes.stdout) : null;
  const configured =
    opts.avdName === undefined ? [] : readAvdResizablePresets(opts.avdName, opts.env);
  const base = {
    width: size?.width ?? null,
    height: size?.height ?? null,
    physicalWidth: size?.physicalWidth ?? null,
    physicalHeight: size?.physicalHeight ?? null,
    density,
    rotation,
    deviceState,
  };
  return { ...base, displayPreset: inferResizablePreset(base, configured) };
}

export function hasDeviceStateChange(change: DeviceStateChange): boolean {
  return [
    change.fold,
    change.posture,
    change.displayPreset,
    change.rotation,
    change.rotate === true ? true : undefined,
  ].some((value) => value !== undefined);
}

function assertValidChange(change: DeviceStateChange): void {
  if (!hasDeviceStateChange(change)) {
    throw new Error(
      "Specify at least one device state change (fold, posture, displayPreset, rotation, or rotate)",
    );
  }
  if (change.fold !== undefined && change.posture !== undefined) {
    throw new Error("Pass either fold or posture, not both");
  }
  if (change.rotation !== undefined && change.rotate === true) {
    throw new Error("Pass either rotation or rotate, not both");
  }
}

function expectedPostureFor(change: DeviceStateChange): DevicePosture | undefined {
  if (change.posture !== undefined) return change.posture;
  if (change.fold === "folded") return "closed";
  if (change.fold === "unfolded") return "opened";
  return undefined;
}

function postureTargetSatisfied(
  current: DeviceDisplayState,
  change: DeviceStateChange,
): boolean {
  const expected = expectedPostureFor(change);
  if (expected === undefined) return true;
  return (
    current.deviceState !== null &&
    deviceStateToPosture(current.deviceState) === expected
  );
}

function rotationTargetSatisfied(
  before: DeviceDisplayState,
  current: DeviceDisplayState,
  change: DeviceStateChange,
): boolean {
  if (change.rotation !== undefined) {
    return current.rotation === change.rotation;
  }
  if (change.rotate === true) {
    return current.rotation !== null && current.rotation !== before.rotation;
  }
  return true;
}

function allTargetsSatisfied(
  before: DeviceDisplayState,
  current: DeviceDisplayState,
  change: DeviceStateChange,
): boolean {
  if (
    change.displayPreset !== undefined &&
    current.displayPreset !== change.displayPreset
  ) {
    return false;
  }
  return (
    postureTargetSatisfied(current, change) &&
    rotationTargetSatisfied(before, current, change)
  );
}

async function waitForDisplaySettle(
  opts: DeviceControlTargetOptions,
  before: DeviceDisplayState,
  change: DeviceStateChange,
  settleTimeoutMs: number,
  pollIntervalMs: number,
): Promise<DeviceDisplayState> {
  const deadline = Date.now() + Math.max(0, settleTimeoutMs);
  let current = await getDeviceDisplayState(opts);
  while (!allTargetsSatisfied(before, current, change)) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for Android device state to settle on ${opts.serial} ` +
          `(observed size=${current.width ?? "?"}x${current.height ?? "?"}, ` +
          `density=${current.density ?? "?"}, rotation=${current.rotation ?? "?"}, ` +
          `deviceState=${current.deviceState ?? "none"}, preset=${current.displayPreset ?? "none"})`,
      );
    }
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    current = await getDeviceDisplayState(opts);
  }
  return current;
}

async function waitForRotationStep(
  opts: DeviceControlTargetOptions,
  previous: RotationDegrees | null,
  settleTimeoutMs: number,
  pollIntervalMs: number,
): Promise<RotationDegrees | null> {
  const deadline = Date.now() + Math.max(0, settleTimeoutMs);
  let current = (await getDeviceDisplayState(opts)).rotation;
  while (Date.now() < deadline && current === previous) {
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    current = (await getDeviceDisplayState(opts)).rotation;
  }
  return current;
}

interface ApplyTiming {
  settleTimeoutMs: number;
  pollIntervalMs: number;
}

async function applyTargetRotation(
  opts: DeviceControlTargetOptions,
  target: RotationDegrees,
  initial: RotationDegrees | null,
  timing: ApplyTiming,
  hooks?: { onBeforeFirstRotate?: () => void; onFirstRotateRejected?: () => void },
): Promise<void> {
  if (initial === null) {
    throw new UnsupportedDeviceControlError(
      "rotation",
      opts.serial,
      "current display rotation could not be read from dumpsys window displays",
    );
  }
  if (initial === target) return;
  let observed: RotationDegrees | null = initial;
  for (let step = 0; step < MAX_ROTATE_STEPS; step += 1) {
    if (step === 0) hooks?.onBeforeFirstRotate?.();
    try {
      await runEmuControl(opts, "rotate", buildEmuRotateArgs(opts.serial));
    } catch (error) {
      if (step === 0 && error instanceof UnsupportedDeviceControlError) {
        hooks?.onFirstRotateRejected?.();
      }
      throw error;
    }
    observed = await waitForRotationStep(
      opts,
      observed,
      timing.settleTimeoutMs,
      timing.pollIntervalMs,
    );
    if (observed === target) return;
  }
  throw new UnsupportedDeviceControlError(
    "rotation",
    opts.serial,
    `emulator did not reach rotation ${target} (observed ${observed ?? "unknown"})`,
  );
}

async function applyFoldOrPosture(
  opts: DeviceControlTargetOptions,
  change: Pick<DeviceStateChange, "fold" | "posture">,
): Promise<void> {
  if (change.fold === "folded") {
    await runEmuControl(opts, "fold", buildEmuFoldArgs(opts.serial));
  } else if (change.fold === "unfolded") {
    await runEmuControl(opts, "unfold", buildEmuUnfoldArgs(opts.serial));
  } else if (change.posture !== undefined) {
    await runEmuControl(
      opts,
      "posture",
      buildEmuPostureArgs(opts.serial, change.posture),
    );
  }
}

async function restoreRecordedDefaults(
  opts: DeviceControlTargetOptions,
  defaults: DeviceStateDefaults,
  timing: ApplyTiming,
): Promise<string[]> {
  const restored: string[] = [];
  if (defaults.displayPreset !== undefined) {
    await runEmuControl(
      opts,
      "displayPreset",
      buildEmuResizeDisplayArgs(opts.serial, defaults.displayPreset),
    );
    restored.push(`displayPreset=${defaults.displayPreset}`);
  }
  if (defaults.posture !== undefined) {
    await runEmuControl(
      opts,
      "posture",
      buildEmuPostureArgs(opts.serial, defaults.posture),
    );
    restored.push(`posture=${defaults.posture}`);
  } else if (defaults.fold !== undefined) {
    await applyFoldOrPosture(opts, { fold: defaults.fold });
    restored.push(`fold=${defaults.fold}`);
  }
  if (defaults.rotation !== undefined) {
    const current = await getDeviceDisplayState(opts);
    await applyTargetRotation(opts, defaults.rotation, current.rotation, timing);
    restored.push(`rotation=${defaults.rotation}`);
  }
  return restored;
}

function primaryControlName(change: DeviceStateChange): string {
  if (change.displayPreset !== undefined) return "displayPreset";
  if (change.posture !== undefined) return "posture";
  if (change.fold !== undefined) return "fold";
  if (change.rotation !== undefined) return "rotation";
  return "rotate";
}

function assertRestorableBeforeState(
  opts: DeviceControlTargetOptions,
  before: DeviceDisplayState,
  change: DeviceStateChange,
): void {
  if (change.displayPreset !== undefined && before.displayPreset === null) {
    throw new UnsupportedDeviceControlError(
      "displayPreset",
      opts.serial,
      "current display geometry does not uniquely match a known Resizable preset, so the original preset cannot be restored",
    );
  }
  if (
    (change.fold !== undefined || change.posture !== undefined) &&
    deviceStateToPosture(before.deviceState) === undefined
  ) {
    throw new UnsupportedDeviceControlError(
      change.posture !== undefined ? "posture" : "fold",
      opts.serial,
      "current foldable posture could not be read from cmd device_state state, so the original posture cannot be restored",
    );
  }
  if (
    (change.rotate === true || change.rotation !== undefined) &&
    before.rotation === null
  ) {
    throw new UnsupportedDeviceControlError(
      change.rotation !== undefined ? "rotation" : "rotate",
      opts.serial,
      "current display rotation could not be read from dumpsys window displays",
    );
  }
}

async function applyDisplayPresetStep(
  opts: DeviceControlTargetOptions,
  before: DeviceDisplayState,
  change: DeviceStateChange,
  applied: DeviceStateDefaults,
): Promise<void> {
  if (change.displayPreset === undefined) return;
  applied.displayPreset = before.displayPreset!;
  try {
    await runEmuControl(
      opts,
      "displayPreset",
      buildEmuResizeDisplayArgs(opts.serial, change.displayPreset),
    );
  } catch (error) {
    if (error instanceof UnsupportedDeviceControlError) {
      delete applied.displayPreset;
    }
    throw error;
  }
}

async function applyHingeStep(
  opts: DeviceControlTargetOptions,
  before: DeviceDisplayState,
  change: DeviceStateChange,
  applied: DeviceStateDefaults,
): Promise<void> {
  if (change.fold === undefined && change.posture === undefined) return;
  applied.posture = deviceStateToPosture(before.deviceState)!;
  try {
    await applyFoldOrPosture(opts, change);
  } catch (error) {
    if (error instanceof UnsupportedDeviceControlError) {
      delete applied.posture;
    }
    throw error;
  }
}

async function applyRelativeRotateStep(
  opts: DeviceControlTargetOptions,
  before: DeviceDisplayState,
  applied: DeviceStateDefaults,
  priorMutated: boolean,
): Promise<DeviceDisplayState> {
  if (priorMutated && before.rotation !== null) {
    applied.rotation = before.rotation;
  }
  const current = priorMutated ? await getDeviceDisplayState(opts) : before;
  if (current.rotation === null) {
    throw new UnsupportedDeviceControlError(
      "rotate",
      opts.serial,
      "current display rotation could not be read from dumpsys window displays before rotating",
    );
  }
  if (before.rotation !== null) applied.rotation = before.rotation;
  try {
    await runEmuControl(opts, "rotate", buildEmuRotateArgs(opts.serial));
  } catch (error) {
    if (!priorMutated && error instanceof UnsupportedDeviceControlError) {
      delete applied.rotation;
    }
    throw error;
  }
  return current;
}

async function applyRotationStep(
  opts: DeviceControlTargetOptions,
  before: DeviceDisplayState,
  change: DeviceStateChange,
  applied: DeviceStateDefaults,
  timing: ApplyTiming,
): Promise<DeviceDisplayState> {
  const priorMutated = hasDeviceStateDefaults(applied);
  if (change.rotation !== undefined) {
    if (priorMutated && before.rotation !== null) {
      applied.rotation = before.rotation;
    }
    const current = priorMutated ? await getDeviceDisplayState(opts) : before;
    await applyTargetRotation(opts, change.rotation, current.rotation, timing, {
      onBeforeFirstRotate: () => {
        if (before.rotation !== null) applied.rotation = before.rotation;
      },
      onFirstRotateRejected: () => {
        if (!priorMutated) delete applied.rotation;
      },
    });
    return current;
  }
  if (change.rotate === true) {
    return applyRelativeRotateStep(opts, before, applied, priorMutated);
  }
  return before;
}

async function rollbackAppliedDefaults(
  opts: DeviceControlTargetOptions,
  applied: DeviceStateDefaults,
  timing: ApplyTiming,
): Promise<boolean> {
  if (!hasDeviceStateDefaults(applied)) return true;
  try {
    const beforeRollback = await getDeviceDisplayState(opts);
    await restoreRecordedDefaults(opts, applied, timing);
    await waitForDisplaySettle(
      opts,
      beforeRollback,
      {
        displayPreset: applied.displayPreset,
        posture: applied.posture,
        fold: applied.fold,
        rotation: applied.rotation,
      },
      timing.settleTimeoutMs,
      timing.pollIntervalMs,
    );
    return true;
  } catch {
    return false;
  }
}

export async function applyDeviceStateChange(
  opts: ApplyDeviceStateOptions,
): Promise<ApplyDeviceStateResult> {
  const { change } = opts;
  assertValidChange(change);
  assertEmulatorSerial(opts.serial, primaryControlName(change));

  const timing: ApplyTiming = {
    settleTimeoutMs: opts.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS,
    pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_SETTLE_POLL_MS,
  };
  const before = await getDeviceDisplayState(opts);
  assertRestorableBeforeState(opts, before, change);

  const defaults = mergeDeviceStateDefaults(undefined, before, change);
  await opts.onBeforeMutate?.(before, defaults);

  const applied: DeviceStateDefaults = {};
  try {
    await applyDisplayPresetStep(opts, before, change, applied);
    await applyHingeStep(opts, before, change, applied);
    const settleBefore = await applyRotationStep(opts, before, change, applied, timing);
    const after = await waitForDisplaySettle(
      opts,
      settleBefore,
      change,
      timing.settleTimeoutMs,
      timing.pollIntervalMs,
    );
    return { before, after, defaults };
  } catch (error) {
    const rolledBack = await rollbackAppliedDefaults(opts, applied, timing);
    if (!rolledBack) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new DeviceStateMutationError(
        `${msg} (rollback to prior device state also failed)`,
        false,
        error,
      );
    }
    throw error;
  }
}

export async function resetDeviceState(
  opts: ResetDeviceStateOptions,
): Promise<ResetDeviceStateResult> {
  assertEmulatorSerial(opts.serial, "reset");
  const timing: ApplyTiming = {
    settleTimeoutMs: opts.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS,
    pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_SETTLE_POLL_MS,
  };

  if (hasDeviceStateDefaults(opts.defaults)) {
    const before = await getDeviceDisplayState(opts);
    const restored = await restoreRecordedDefaults(opts, opts.defaults!, timing);
    const state = await waitForDisplaySettle(
      opts,
      before,
      {
        displayPreset: opts.defaults!.displayPreset,
        posture: opts.defaults!.posture,
        fold: opts.defaults!.fold,
        rotation: opts.defaults!.rotation,
      },
      timing.settleTimeoutMs,
      timing.pollIntervalMs,
    );
    return { restored, state };
  }

  const before = await getDeviceDisplayState(opts);
  const restored: string[] = [];
  const posture = deviceStateToPosture(before.deviceState);
  const needsUnfold = posture !== undefined && posture !== "opened";
  if (needsUnfold) {
    await runEmuControl(opts, "unfold", buildEmuUnfoldArgs(opts.serial));
    restored.push("fold=unfolded");
  }
  const needsRotate = before.rotation !== null && before.rotation !== 0;
  if (needsRotate) {
    await applyTargetRotation(opts, 0, before.rotation, timing);
    restored.push("rotation=0");
  }
  const state =
    restored.length === 0
      ? before
      : await waitForDisplaySettle(
          opts,
          before,
          {
            ...(needsUnfold ? { fold: "unfolded" as const } : {}),
            ...(needsRotate ? { rotation: 0 as const } : {}),
          },
          timing.settleTimeoutMs,
          timing.pollIntervalMs,
        );
  return { restored, state };
}

export async function withDeviceState<T>(
  opts: ApplyDeviceStateOptions,
  run: (applied: ApplyDeviceStateResult) => Promise<T>,
): Promise<T> {
  const applied = await applyDeviceStateChange(opts);
  let result!: T;
  let runError: unknown;
  let failed = false;
  try {
    result = await run(applied);
  } catch (error) {
    failed = true;
    runError = error;
  }
  try {
    await resetDeviceState({
      serial: opts.serial,
      avdName: opts.avdName,
      sdk: opts.sdk,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      settleTimeoutMs: opts.settleTimeoutMs,
      pollIntervalMs: opts.pollIntervalMs,
      defaults: applied.defaults,
    });
  } catch (resetError) {
    if (!failed) throw resetError;
  }
  if (failed) throw runError;
  return result;
}
