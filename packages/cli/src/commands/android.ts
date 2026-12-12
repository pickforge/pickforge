import path from "node:path";
import {
  applyDeviceStateChange,
  assertUiTreeMaxChars,
  back,
  clearAndroidSessionDeviceDefaults,
  clearLogcat,
  compactUiTree,
  DEFAULT_RAW_MAX_CHARS,
  DEVICE_POSTURES,
  DISPLAY_PRESETS,
  FOLD_ACTIONS,
  getAndroidSessionDeviceDefaults,
  getDeviceDisplayState,
  hasDeviceStateChange,
  getScreenDensity,
  getUiTree,
  home,
  installApk,
  launchApp,
  limitRawUiTree,
  logcat,
  maybeWaitForGuestReady,
  recordAndroidSessionDeviceDefaults,
  resetDeviceState,
  ROTATION_DEGREES,
  runAdb,
  screenshot,
  swipe,
  tap,
  typeText,
  type DeviceDisplayState,
  type DevicePosture,
  type DeviceStateChange,
  type DisplayPreset,
  type FoldAction,
  type RotationDegrees,
} from "@pickforge/lab-android";
import { listSessions, redactSecrets } from "@pickforge/lab-core";
import fs from "node:fs";
import {
  captureToTarget,
  parseIntArg,
  resolveScreenshotTarget,
  resolveSessionRecord,
  runReported,
  type BaseCliOptions,
  type ScreenshotTargetOptions,
} from "./shared.js";

export interface AndroidTargetOptions extends BaseCliOptions {
  session?: string;
  serial?: string;
  waitReady?: string;
}

function waitReadySecondsOf(opts: AndroidTargetOptions): number | undefined {
  if (opts.waitReady === undefined) {
    return undefined;
  }
  return parseIntArg(opts.waitReady, "--wait-ready");
}

function progressToStderr(message: string): void {
  console.error(message);
}

interface AndroidTarget {
  serial: string;
  sessionId?: string;
}

async function resolveAndroidTarget(
  opts: AndroidTargetOptions,
): Promise<AndroidTarget> {
  if (opts.serial !== undefined && opts.session !== undefined) {
    throw new Error("Pass either --session or --serial, not both");
  }
  if (opts.serial !== undefined) {
    return { serial: opts.serial };
  }
  const record = await resolveSessionRecord("android", opts);
  const serial = record.android?.serial;
  if (serial === undefined) {
    throw new Error(`Session ${record.id} has no device serial recorded`);
  }
  return { serial, sessionId: record.id };
}

function targetData(target: AndroidTarget): Record<string, unknown> {
  const data: Record<string, unknown> = { serial: target.serial };
  if (target.sessionId !== undefined) {
    data.sessionId = target.sessionId;
  }
  return data;
}

export async function runAndroidInstallApk(
  apk: string,
  opts: AndroidTargetOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const waitReadySeconds = waitReadySecondsOf(opts);
    const target = await resolveAndroidTarget(opts);
    const apkPath = path.resolve(apk);
    const guestReady = await maybeWaitForGuestReady({
      serial: target.serial,
      waitReadySeconds,
      onProgress: progressToStderr,
    });
    await installApk({ serial: target.serial, apkPath });
    const data: Record<string, unknown> = { ...targetData(target), apkPath };
    if (guestReady !== undefined) {
      data.guestReady = guestReady;
    }
    return {
      data,
      lines: [`installed ${apkPath} on ${target.serial}`],
    };
  });
}

export interface AndroidLaunchAppOptions extends AndroidTargetOptions {
  activity?: string;
}

export async function runAndroidLaunchApp(
  packageName: string,
  opts: AndroidLaunchAppOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const waitReadySeconds = waitReadySecondsOf(opts);
    const target = await resolveAndroidTarget(opts);
    const guestReady = await maybeWaitForGuestReady({
      serial: target.serial,
      waitReadySeconds,
      onProgress: progressToStderr,
    });
    const launched = await launchApp({
      serial: target.serial,
      packageName,
      activity: opts.activity,
    });
    const data: Record<string, unknown> = {
      ...targetData(target),
      packageName,
      ...launched,
    };
    if (guestReady !== undefined) {
      data.guestReady = guestReady;
    }
    return {
      data,
      lines: [
        `launched ${launched.component} on ${target.serial} (pid ${launched.pid})`,
      ],
    };
  });
}

export interface AndroidScreenshotOptions
  extends AndroidTargetOptions,
    ScreenshotTargetOptions {}

export async function runAndroidScreenshot(
  opts: AndroidScreenshotOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const target = await resolveAndroidTarget(opts);
    const destination = await resolveScreenshotTarget(
      opts,
      "android",
      target.sessionId,
    );
    const data = await captureToTarget(destination, async (outPath) => {
      await screenshot({ serial: target.serial, outPath });
    });
    Object.assign(data, targetData(target));
    const lines = [`screenshot saved to ${destination.outPath}`];
    if (data.runId !== undefined) {
      lines.push(`run: ${data.runId}`);
    }
    return { data, lines };
  });
}

export async function runAndroidTap(
  x: string,
  y: string,
  opts: AndroidTargetOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const target = await resolveAndroidTarget(opts);
    const parsedX = parseIntArg(x, "x");
    const parsedY = parseIntArg(y, "y");
    await tap({ serial: target.serial, x: parsedX, y: parsedY });
    return {
      data: { ...targetData(target), x: parsedX, y: parsedY },
      lines: [`tapped (${parsedX}, ${parsedY}) on ${target.serial}`],
    };
  });
}

export async function runAndroidSwipe(
  coordinates: { x1: string; y1: string; x2: string; y2: string },
  durationMs: string | undefined,
  opts: AndroidTargetOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const gesture = {
      fromX: parseIntArg(coordinates.x1, "x1"),
      fromY: parseIntArg(coordinates.y1, "y1"),
      toX: parseIntArg(coordinates.x2, "x2"),
      toY: parseIntArg(coordinates.y2, "y2"),
      ...(durationMs === undefined
        ? {}
        : { durationMs: parseIntArg(durationMs, "durationMs") }),
    };
    const target = await resolveAndroidTarget(opts);
    await swipe({ serial: target.serial, ...gesture });
    return {
      data: { ...targetData(target), ...gesture },
      lines: [
        `swiped (${gesture.fromX}, ${gesture.fromY}) to ` +
          `(${gesture.toX}, ${gesture.toY}) on ${target.serial}`,
      ],
    };
  });
}

export async function runAndroidType(
  text: string,
  opts: AndroidTargetOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const target = await resolveAndroidTarget(opts);
    await typeText({ serial: target.serial, text });
    return {
      data: { ...targetData(target), length: text.length },
      lines: [`typed ${text.length} character(s) on ${target.serial}`],
    };
  });
}

export async function runAndroidBack(
  opts: AndroidTargetOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const target = await resolveAndroidTarget(opts);
    await back({ serial: target.serial });
    return {
      data: targetData(target),
      lines: [`pressed back on ${target.serial}`],
    };
  });
}

export async function runAndroidHome(
  opts: AndroidTargetOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const target = await resolveAndroidTarget(opts);
    await home({ serial: target.serial });
    return {
      data: targetData(target),
      lines: [`pressed home on ${target.serial}`],
    };
  });
}

export interface AndroidUiTreeOptions extends AndroidTargetOptions {
  out?: string;
  raw?: boolean;
  maxChars?: string;
}

function formatUiTreeSavedLines(
  outPath: string,
  density: number | null,
  truncated: boolean,
): string[] {
  const lines = [`ui tree saved to ${outPath}`];
  if (density !== null) lines.push(`density: ${density} dpi`);
  if (truncated) lines.push("truncated: true (raise --max-chars to see the rest)");
  return lines;
}

function rawTruncationNotice(shown: number, total: number, maxChars: number): string {
  return (
    `[truncated: ${shown} of ${total} chars shown, maxChars ${maxChars}. ` +
    "Raise --max-chars to see the rest.]"
  );
}

async function writeUiTreeFile(out: string, content: string): Promise<string> {
  const outPath = path.resolve(out);
  await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
  await fs.promises.writeFile(outPath, `${content}\n`, "utf8");
  return outPath;
}

async function reportRawUiTree(
  target: AndroidTarget,
  xml: string,
  density: number | null,
  maxChars: number | undefined,
  opts: AndroidUiTreeOptions,
): Promise<{ data: Record<string, unknown>; lines: string[] }> {
  const limited = limitRawUiTree(
    redactSecrets(xml, { preserveXmlPasswordFlags: true }),
    maxChars,
  );
  const meta = {
    ...targetData(target),
    format: "raw" as const,
    density,
    truncated: limited.truncated,
    totalChars: limited.totalChars,
  };
  if (opts.out !== undefined) {
    const outPath = await writeUiTreeFile(opts.out, limited.xml);
    return {
      data: { ...meta, path: outPath },
      lines: formatUiTreeSavedLines(outPath, density, limited.truncated),
    };
  }
  if (opts.json !== true) {
    if (density !== null) progressToStderr(`density: ${density} dpi`);
    if (limited.truncated) {
      progressToStderr(
        rawTruncationNotice(
          limited.xml.length,
          limited.totalChars,
          maxChars ?? DEFAULT_RAW_MAX_CHARS,
        ),
      );
    }
  }
  return { data: { ...meta, xml: limited.xml }, lines: [limited.xml] };
}

async function reportCompactUiTree(
  target: AndroidTarget,
  xml: string,
  density: number | null,
  maxChars: number | undefined,
  opts: AndroidUiTreeOptions,
): Promise<{ data: Record<string, unknown>; lines: string[] }> {
  // Compact from the unredacted XML so password="false" flags are preserved;
  // every label and line is redacted by compactUiTree (#384).
  const { tree, ...compact } = compactUiTree(xml, {
    maxChars,
    redact: redactSecrets,
    maxCharsLabel: "--max-chars",
  });
  const meta = {
    ...targetData(target),
    format: "compact" as const,
    density,
    ...compact,
  };
  if (opts.out !== undefined) {
    const outPath = await writeUiTreeFile(opts.out, tree);
    return {
      data: { ...meta, path: outPath },
      lines: formatUiTreeSavedLines(outPath, density, compact.truncated),
    };
  }
  const header = density === null ? [] : [`density: ${density} dpi`];
  return { data: { ...meta, tree }, lines: [...header, tree] };
}

export async function runAndroidUiTree(
  opts: AndroidUiTreeOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const maxChars =
      opts.maxChars === undefined
        ? undefined
        : parseIntArg(opts.maxChars, "--max-chars");
    if (maxChars !== undefined) {
      assertUiTreeMaxChars(maxChars);
    }
    const target = await resolveAndroidTarget(opts);
    const xml = await getUiTree({ serial: target.serial });
    const density = await getScreenDensity({ serial: target.serial });
    return opts.raw === true
      ? reportRawUiTree(target, xml, density, maxChars, opts)
      : reportCompactUiTree(target, xml, density, maxChars, opts);
  });
}

export interface AndroidLogcatOptions extends AndroidTargetOptions {
  lines?: string;
  filter?: string;
  clear?: boolean;
}

export async function runAndroidLogcat(
  opts: AndroidLogcatOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const target = await resolveAndroidTarget(opts);
    if (opts.clear === true) {
      await clearLogcat({ serial: target.serial });
      return {
        data: { ...targetData(target), cleared: true },
        lines: [`cleared logcat buffer on ${target.serial}`],
      };
    }
    const output = redactSecrets(
      await logcat({
        serial: target.serial,
        lines:
          opts.lines === undefined
            ? undefined
            : parseIntArg(opts.lines, "--lines"),
        filter: opts.filter,
      }),
    );
    return {
      data: { ...targetData(target), output },
      lines: [output.replace(/\n$/, "")],
    };
  });
}

async function resolveImplicitAndroidTarget(
  opts: AndroidTargetOptions,
): Promise<AndroidTarget | undefined> {
  // Fall back to a raw, untargeted adb call only when there is genuinely no
  // running android session anywhere under PICKFORGE_HOME. If this project has
  // no session but other projects do, fail closed rather than guessing a
  // device another project owns. Ambiguous (multiple-session) or any other
  // resolution failure also fails closed.
  return resolveAndroidTarget(opts).then(
    (target) => target,
    async (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith("No running android session")) {
        throw error;
      }
      const running = (await listSessions()).filter(
        (record) => record.type === "android" && record.status === "running",
      );
      if (running.length > 0) {
        throw new Error(
          "No running android session for this project, but other projects " +
            "have running android sessions. Pass --session <id> or --serial " +
            "<serial>, or run the command from the project that owns the session.",
        );
      }
      return undefined;
    },
  );
}

async function resolveAdbTarget(
  opts: AndroidTargetOptions,
): Promise<AndroidTarget | undefined> {
  if (opts.serial !== undefined || opts.session !== undefined) {
    return resolveAndroidTarget(opts);
  }
  return resolveImplicitAndroidTarget(opts);
}

function writeAdbResult(
  result: Awaited<ReturnType<typeof runAdb>>,
  opts: AndroidTargetOptions,
  target: AndroidTarget | undefined,
): void {
  if (opts.json === true) {
    const report: Record<string, unknown> = {
      ok: result.ok,
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      errors: result.ok ? [] : [`adb exited with code ${result.code}`],
    };
    if (target?.serial !== undefined) report.serial = target.serial;
    if (target?.sessionId !== undefined) report.sessionId = target.sessionId;
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
}

function writeAdbFailure(message: string, opts: AndroidTargetOptions): void {
  if (opts.json === true) {
    console.log(JSON.stringify({ ok: false, errors: [message] }, null, 2));
    return;
  }
  console.error(`error: ${message}`);
}

export interface AndroidDeviceStateOptions extends AndroidTargetOptions {
  fold?: string;
  posture?: string;
  displayPreset?: string;
  rotation?: string;
  rotate?: boolean;
  reset?: boolean;
}

function parseChoice<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  flag: string,
): T | undefined {
  if (raw === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new Error(
      `Invalid ${flag} "${raw}": expected one of ${allowed.join(", ")}`,
    );
  }
  return raw as T;
}

function parseRotationOption(raw: string | undefined): RotationDegrees | undefined {
  if (raw === undefined) return undefined;
  const parsed = parseIntArg(raw, "--rotation");
  if (!(ROTATION_DEGREES as readonly number[]).includes(parsed)) {
    throw new Error(
      `Invalid --rotation "${raw}": expected one of ${ROTATION_DEGREES.join(", ")}`,
    );
  }
  return parsed as RotationDegrees;
}

function describeDisplayState(serial: string, state: DeviceDisplayState): string {
  const size =
    state.width !== null && state.height !== null
      ? `${state.width}x${state.height}`
      : "unknown size";
  const parts = [size];
  if (state.density !== null) parts.push(`${state.density}dpi`);
  if (state.rotation !== null) parts.push(`rotation=${state.rotation}`);
  if (state.deviceState !== null) parts.push(`state=${state.deviceState}`);
  if (state.displayPreset !== null) parts.push(`preset=${state.displayPreset}`);
  return `${serial}: ${parts.join(" ")}`;
}

function buildCliDeviceStateChange(
  opts: AndroidDeviceStateOptions,
): DeviceStateChange | undefined {
  const fold = parseChoice<FoldAction>(opts.fold, FOLD_ACTIONS, "--fold");
  const posture = parseChoice<DevicePosture>(
    opts.posture,
    DEVICE_POSTURES,
    "--posture",
  );
  const displayPreset = parseChoice<DisplayPreset>(
    opts.displayPreset,
    DISPLAY_PRESETS,
    "--display-preset",
  );
  const rotation = parseRotationOption(opts.rotation);
  const rotate = opts.rotate === true;
  const change: DeviceStateChange = {
    ...(fold === undefined ? {} : { fold }),
    ...(posture === undefined ? {} : { posture }),
    ...(displayPreset === undefined ? {} : { displayPreset }),
    ...(rotation === undefined ? {} : { rotation }),
    ...(rotate ? { rotate: true } : {}),
  };
  return hasDeviceStateChange(change) ? change : undefined;
}

export async function runAndroidDeviceState(
  opts: AndroidDeviceStateOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const target = await resolveAndroidTarget(opts);
    const change = buildCliDeviceStateChange(opts);
    if (opts.reset === true && change !== undefined) {
      throw new Error("Pass --reset alone, not combined with state mutations");
    }
    if (opts.reset === true) {
      const defaults =
        target.sessionId === undefined
          ? undefined
          : await getAndroidSessionDeviceDefaults(target.sessionId);
      const result = await resetDeviceState({ serial: target.serial, defaults });
      if (target.sessionId !== undefined) {
        await clearAndroidSessionDeviceDefaults(target.sessionId);
      }
      return {
        data: {
          ...targetData(target),
          reset: true,
          restored: result.restored,
          state: result.state,
        },
        lines: [
          `reset device state (${result.restored.length > 0 ? result.restored.join(", ") : "already default"})`,
          describeDisplayState(target.serial, result.state),
        ],
      };
    }
    if (change === undefined) {
      const state = await getDeviceDisplayState({ serial: target.serial });
      return {
        data: { ...targetData(target), state },
        lines: [describeDisplayState(target.serial, state)],
      };
    }
    const applied = await applyDeviceStateChange({
      serial: target.serial,
      change,
    });
    if (target.sessionId !== undefined) {
      await recordAndroidSessionDeviceDefaults(
        target.sessionId,
        applied.defaults,
      );
    }
    return {
      data: {
        ...targetData(target),
        before: applied.before,
        state: applied.after,
        defaults: applied.defaults,
      },
      lines: [describeDisplayState(target.serial, applied.after)],
    };
  });
}

export async function runAndroidAdb(
  args: string[],
  opts: AndroidTargetOptions,
): Promise<number> {
  try {
    const target = await resolveAdbTarget(opts);
    const result = await runAdb(
      target === undefined ? { args } : { serial: target.serial, args },
    );
    writeAdbResult(result, opts, target);
    return result.ok ? 0 : (result.code ?? 1);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeAdbFailure(message, opts);
    return 1;
  }
}
