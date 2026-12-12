import { readPickforgeEnv, type EnvLike } from "@pickforge/lab-core";
import {
  assertGenymotionDeviceName,
  detectGenymotion,
  GenymotionError,
  type GenymotionStatus,
} from "./genymotion.js";

export const ANDROID_BACKENDS = ["avd", "genymotion"] as const;
export type AndroidBackendName = (typeof ANDROID_BACKENDS)[number];
export type AndroidBackendSelection = "auto" | AndroidBackendName;

export const ANDROID_BACKEND_SELECTIONS: readonly AndroidBackendSelection[] = [
  "auto",
  ...ANDROID_BACKENDS,
];

/** Session record `meta` key that names the backend of an Android session. */
export const ANDROID_BACKEND_META_KEY = "androidBackend";

export interface SelectAndroidBackendOptions {
  /** Explicit selection; otherwise BRONTES_ANDROID_BACKEND, then `auto`. */
  backend?: AndroidBackendSelection;
  /** Genymotion device; otherwise BRONTES_ANDROID_GENYMOTION_DEVICE. */
  genymotionDevice?: string;
  /** AVD-only options (`port`, `readOnly`) make `auto` pick the AVD. */
  avdOnlyOptions?: boolean;
  env?: EnvLike;
  gmtool?: string;
  signal?: AbortSignal;
}

export type AndroidBackendChoice =
  | { backend: "avd"; requested: AndroidBackendSelection; reason: string }
  | {
      backend: "genymotion";
      requested: AndroidBackendSelection;
      reason: string;
      deviceName: string;
      gmtool: string;
    };

export function parseAndroidBackend(value: string, source: string): AndroidBackendSelection {
  const normalized = value.trim().toLowerCase();
  if ((ANDROID_BACKEND_SELECTIONS as readonly string[]).includes(normalized)) {
    return normalized as AndroidBackendSelection;
  }
  throw new Error(
    `Invalid Android backend "${value}" from ${source}: ` +
      `expected one of ${ANDROID_BACKEND_SELECTIONS.join(", ")}`,
  );
}

function requestedBackend(opts: SelectAndroidBackendOptions, env: EnvLike): AndroidBackendSelection {
  if (opts.backend !== undefined) {
    return parseAndroidBackend(opts.backend, "the backend option");
  }
  const fromEnv = readPickforgeEnv(env, "ANDROID_BACKEND");
  if (fromEnv === undefined || fromEnv.trim() === "") return "auto";
  return parseAndroidBackend(fromEnv, "BRONTES_ANDROID_BACKEND");
}

function requestedDevice(opts: SelectAndroidBackendOptions, env: EnvLike): string | undefined {
  const name = opts.genymotionDevice ?? readPickforgeEnv(env, "ANDROID_GENYMOTION_DEVICE");
  if (name === undefined || name === "") return undefined;
  assertGenymotionDeviceName(name);
  return name;
}

/** Why Genymotion cannot serve a session, or the device it should start. */
function genymotionVerdict(
  status: GenymotionStatus,
  device: string | undefined,
): { deviceName: string } | { problem: string } {
  if (status.gmtool === null) {
    return { problem: "gmtool not found (install Genymotion Desktop or set BRONTES_GMTOOL_BIN)" };
  }
  if (!status.healthy) {
    return { problem: `gmtool is not healthy: ${status.error ?? "unknown error"}` };
  }
  if (device !== undefined) {
    return status.usableDevices.includes(device)
      ? { deviceName: device }
      : { problem: `Genymotion device "${device}" is missing or already running` };
  }
  const first = status.usableDevices[0];
  return first === undefined
    ? { problem: "no stopped Genymotion device; create one in Genymotion Desktop" }
    : { deviceName: first };
}

/**
 * Picks the backend for a new Android session. `auto` prefers a healthy
 * Genymotion with a stopped device and otherwise falls back to the AVD
 * emulator. An explicit `genymotion` request fails with the reason instead.
 */
export async function selectAndroidBackend(
  opts: SelectAndroidBackendOptions = {},
): Promise<AndroidBackendChoice> {
  const env = opts.env ?? process.env;
  const requested = requestedBackend(opts, env);
  if (requested === "avd") {
    return { backend: "avd", requested, reason: "AVD backend requested" };
  }
  if (opts.avdOnlyOptions === true) {
    if (requested === "genymotion") {
      throw new GenymotionError("The port and read-only options need the AVD backend");
    }
    return { backend: "avd", requested, reason: "AVD-only options requested" };
  }
  const device = requestedDevice(opts, env);
  const status = await detectGenymotion({ env, gmtool: opts.gmtool, signal: opts.signal });
  const verdict = genymotionVerdict(status, device);
  if ("deviceName" in verdict) {
    return {
      backend: "genymotion",
      requested,
      reason: `Genymotion device "${verdict.deviceName}" is available`,
      deviceName: verdict.deviceName,
      gmtool: status.gmtool as string,
    };
  }
  if (requested === "genymotion") {
    throw new GenymotionError(`Genymotion backend requested but ${verdict.problem}`);
  }
  return { backend: "avd", requested, reason: `falling back to AVD: ${verdict.problem}` };
}
