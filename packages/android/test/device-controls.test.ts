import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANDROID_DEVICE_DEFAULTS_META_KEY,
  applyDeviceStateChange,
  buildDeviceStateArgs,
  buildEmuFoldArgs,
  buildEmuPostureArgs,
  buildEmuResizeDisplayArgs,
  buildEmuRotateArgs,
  buildEmuUnfoldArgs,
  buildWindowDisplaysArgs,
  buildWmSizeArgs,
  clearAndroidSessionDeviceDefaults,
  clearSdkLookupCache,
  destroyAndroidSession,
  deviceStateToPosture,
  getAndroidSessionDeviceDefaults,
  getDeviceDisplayState,
  inferResizablePreset,
  isEmulatorSerial,
  mergeDefaultsRecords,
  mergeDeviceStateDefaults,
  mutateAndroidSessionDeviceState,
  parseDeviceStateOutput,
  parseEmuConsoleError,
  parseResizableConfigs,
  parseRotationDegrees,
  parseWmSize,
  recordAndroidSessionDeviceDefaults,
  resetAndroidSessionDeviceState,
  resetDeviceState,
  rotationStepsClockwise,
  UnsupportedDeviceControlError,
  withDeviceState,
} from "../src/index.js";
import { createSession, getSession } from "@pickforge/lab-core";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearSdkLookupCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeEmulatorState {
  profile: "foldable" | "resizable" | "phone";
  width: number;
  height: number;
  density: number;
  rotation: 0 | 90 | 180 | 270;
  deviceState: string | null;
  formDraft: string;
  history: string[];
  koOn?: Partial<Record<"fold" | "unfold" | "posture" | "resize-display" | "rotate", string>>;
  failRotateOnStep?: number;
  rotateCount?: number;
  freezeState?: boolean;
  hideRotation?: boolean;
  hideRotationAfterPosture?: boolean;
  hideDeviceStateAfterFold?: boolean;
  postureChangesRotationTo?: 0 | 90 | 180 | 270;
  dropReplyOn?: Partial<Record<"fold" | "unfold" | "posture" | "resize-display" | "rotate", boolean>>;
}

function makeFakeSdk(initial: FakeEmulatorState): {
  sdk: string;
  stateFile: string;
  readState: () => FakeEmulatorState;
} {
  const sdk = makeTempDir("pickforge-devctrl-sdk-");
  const platformTools = path.join(sdk, "platform-tools");
  fs.mkdirSync(platformTools, { recursive: true });
  const stateFile = path.join(sdk, "emu-state.json");
  const historyFile = path.join(sdk, "emu-history.log");
  fs.writeFileSync(stateFile, JSON.stringify(initial), "utf8");
  fs.writeFileSync(historyFile, "", "utf8");

  const adbScript = `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = ${JSON.stringify(stateFile)};
const historyPath = ${JSON.stringify(historyFile)};
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => {
  const tmp = statePath + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
  fs.renameSync(tmp, statePath);
};

let i = 0;
let serial = "";
if (args[i] === "-s") {
  serial = args[i + 1] || "";
  i += 2;
}
const cmd = args.slice(i);
fs.appendFileSync(historyPath, serial + ":" + cmd.join(" ") + "\\n", "utf8");

if (cmd[0] === "emu") {
  const sub = cmd[1];
  if (sub === "kill") {
    process.stdout.write("OK: killing emulator, bye bye\\n");
    process.exit(0);
  }
  if (state.koOn && state.koOn[sub]) {
    process.stdout.write("KO: " + state.koOn[sub] + "\\n");
    process.exit(0);
  }
  if (sub === "fold") {
    if (state.profile !== "foldable") {
      process.stdout.write("KO: Failed to set posture\\n");
      process.exit(0);
    }
    state.width = 1080;
    state.height = 2092;
    state.density = 420;
    state.deviceState = state.hideDeviceStateAfterFold ? null : "CLOSED";
    save();
    if (state.dropReplyOn && state.dropReplyOn.fold) {
      process.stderr.write("error: device offline\\n");
      process.exit(1);
    }
    process.stdout.write("OK\\n");
    process.exit(0);
  }
  if (sub === "unfold") {
    if (state.profile !== "foldable") {
      process.stdout.write("KO: Failed to set posture\\n");
      process.exit(0);
    }
    state.width = 2208;
    state.height = 1840;
    state.density = 420;
    state.deviceState = "OPENED";
    save();
    process.stdout.write("OK\\n");
    process.exit(0);
  }
  if (sub === "posture") {
    if (state.profile !== "foldable") {
      process.stdout.write("KO: Failed to set posture\\n");
      process.exit(0);
    }
    const map = { "1": "CLOSED", "2": "HALF_OPENED", "3": "OPENED", "4": "FLIPPED", "5": "TENT" };
    const next = map[cmd[2]];
    if (!next) {
      process.stdout.write("KO: invalid posture\\n");
      process.exit(0);
    }
    if (state.hideDeviceStateAfterFold) {
      state.deviceState = null;
    } else {
      state.deviceState = next;
    }
    if (state.postureChangesRotationTo !== undefined && next === "HALF_OPENED") {
      state.rotation = state.postureChangesRotationTo;
    }
    if (state.hideRotationAfterPosture && next === "HALF_OPENED") {
      state.hideRotation = true;
    }
    if (next === "CLOSED") {
      state.width = 1080;
      state.height = 2092;
    } else {
      state.width = 2208;
      state.height = 1840;
      if (state.hideRotationAfterPosture && next === "OPENED") {
        state.hideRotation = false;
      }
    }
    save();
    process.stdout.write("OK\\n");
    process.exit(0);
  }
  if (sub === "resize-display") {
    if (state.profile !== "resizable") {
      process.stdout.write("KO: Failed to resize display\\n");
      process.exit(0);
    }
    const presets = {
      "0": [1080, 2400, 420],
      "1": [2208, 1840, 420],
      "2": [1920, 1200, 320],
      "3": [1920, 1080, 320],
    };
    const next = presets[cmd[2]];
    if (!next) {
      process.stdout.write("KO: invalid display preset\\n");
      process.exit(0);
    }
    [state.width, state.height, state.density] = next;
    save();
    process.stdout.write("OK\\n");
    process.exit(0);
  }
  if (sub === "rotate") {
    state.rotateCount = (state.rotateCount || 0) + 1;
    if (state.failRotateOnStep && state.rotateCount === state.failRotateOnStep) {
      save();
      process.stdout.write("KO: rotation step rejected\\n");
      process.exit(0);
    }
    if (!state.freezeState) {
      const order = [0, 90, 180, 270];
      state.rotation = order[(order.indexOf(state.rotation) + 1) % 4];
    }
    save();
    process.stdout.write("OK\\n");
    process.exit(0);
  }
}

if (cmd[0] === "shell") {
  const joined = cmd.slice(1).join(" ");
  if (joined === "wm size") {
    const rotated = state.rotation === 90 || state.rotation === 270;
    const w = rotated ? state.height : state.width;
    const h = rotated ? state.width : state.height;
    process.stdout.write("Physical size: " + w + "x" + h + "\\n");
    process.exit(0);
  }
  if (joined === "wm density") {
    process.stdout.write("Physical density: " + state.density + "\\n");
    process.exit(0);
  }
  if (joined === "dumpsys window displays") {
    if (state.hideRotation) {
      process.stdout.write("  Display: mDisplayId=0\\n");
      process.exit(0);
    }
    process.stdout.write("  Display: mDisplayId=0\\n    mCurrentRotation=ROTATION_" + state.rotation + "\\n");
    process.exit(0);
  }
  if (joined === "cmd device_state state") {
    if (state.deviceState === null) {
      process.stderr.write("Can't find service: device_state\\n");
      process.exit(1);
    }
    process.stdout.write("Committed state: 3:" + state.deviceState + "\\n");
    process.exit(0);
  }
  if (joined.startsWith("uiautomator dump")) {
    process.stdout.write("UI hierchary dumped to: /sdcard/pickforge-lab-ui.xml\\n");
    process.exit(0);
  }
  if (joined.startsWith("cat /sdcard/pickforge-lab-ui.xml")) {
    const layout = state.width >= 1800 ? "two-pane" : "single-pane";
    process.stdout.write(
      '<hierarchy rotation="' + (state.rotation / 90) + '">' +
      '<node class="android.widget.FrameLayout" resource-id="com.demo:id/root" bounds="[0,0][' + state.width + ',' + state.height + ']">' +
      '<node class="android.widget.TextView" text="' + layout + '" bounds="[0,0][200,100]"/>' +
      '<node class="android.widget.EditText" text="' + state.formDraft + '" bounds="[0,120][400,220]"/>' +
      '</node></hierarchy>'
    );
    process.exit(0);
  }
  if (joined.startsWith("rm -f /sdcard/pickforge-lab-ui.xml")) {
    process.exit(0);
  }
}
process.exit(0);
`;
  const adbPath = path.join(platformTools, "adb");
  fs.writeFileSync(adbPath, adbScript, { mode: 0o755 });
  return {
    sdk,
    stateFile,
    readState: () => {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8")) as FakeEmulatorState;
      const lines = fs
        .readFileSync(historyFile, "utf8")
        .split("\n")
        .filter((line) => line.length > 0);
      return { ...parsed, history: lines };
    },
  };
}

describe("android device-controls unit builders and parsers (#355)", () => {
  it("builds argv arrays and rejects non-emulator serials for emu controls", () => {
    expect(isEmulatorSerial("emulator-5554")).toBe(true);
    expect(isEmulatorSerial("192.168.56.101:5555")).toBe(false);
    expect(buildEmuFoldArgs("emulator-5554")).toEqual(["-s", "emulator-5554", "emu", "fold"]);
    expect(buildEmuUnfoldArgs("emulator-5554")).toEqual(["-s", "emulator-5554", "emu", "unfold"]);
    expect(buildEmuPostureArgs("emulator-5554", "half-opened")).toEqual([
      "-s",
      "emulator-5554",
      "emu",
      "posture",
      "2",
    ]);
    expect(buildEmuResizeDisplayArgs("emulator-5554", "tablet")).toEqual([
      "-s",
      "emulator-5554",
      "emu",
      "resize-display",
      "2",
    ]);
    expect(buildEmuRotateArgs("emulator-5554")).toEqual(["-s", "emulator-5554", "emu", "rotate"]);
    expect(buildWmSizeArgs("192.168.56.101:5555")).toEqual([
      "-s",
      "192.168.56.101:5555",
      "shell",
      "wm",
      "size",
    ]);
    expect(buildDeviceStateArgs("emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "cmd",
      "device_state",
      "state",
    ]);
    expect(buildWindowDisplaysArgs("emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "dumpsys",
      "window",
      "displays",
    ]);

    expect(() => buildEmuFoldArgs("192.168.56.101:5555")).toThrow(
      UnsupportedDeviceControlError,
    );
  });

  it("parses console errors, wm size, rotation, device_state, and resizable presets", () => {
    expect(parseEmuConsoleError("KO: Failed to set posture\n", "")).toBe(
      "Failed to set posture",
    );
    expect(parseEmuConsoleError("OK\n", "")).toBeNull();

    expect(
      parseWmSize("Physical size: 1080x2400\nOverride size: 1920x1200\n"),
    ).toEqual({
      width: 1920,
      height: 1200,
      physicalWidth: 1080,
      physicalHeight: 2400,
    });
    expect(parseRotationDegrees("  mCurrentRotation=ROTATION_270\n")).toBe(270);
    expect(parseRotationDegrees("SurfaceOrientation: 1\n")).toBe(90);
    // Secondary display with named rotation must not override primary numeric rotation.
    expect(
      parseRotationDegrees(
        "  Display: mDisplayId=0\n    mCurrentRotation=1\n  Display: mDisplayId=2\n    mCurrentRotation=ROTATION_270\n",
      ),
    ).toBe(90);
    expect(parseDeviceStateOutput("Committed state: 2:HALF_OPENED\n")).toBe(
      "HALF_OPENED",
    );
    expect(deviceStateToPosture("HALF_OPENED")).toBe("half-opened");
    // AOSP resizable_display_config.cpp geometries (1768x2208@420 and 1920x1200@240).
    expect(
      inferResizablePreset({ width: 1768, height: 2208, density: 420 }),
    ).toBe("unfolded");
    expect(
      inferResizablePreset({ width: 1920, height: 1200, density: 240 }),
    ).toBe("tablet");
    const customPresets = parseResizableConfigs(
      "hw.resizable.configs = phone-0-1080-2400-420, foldable-1-1600-2000-360, tablet-2-1920-1200-240, desktop-3-1920-1080-160\n",
    );
    expect(
      inferResizablePreset({ width: 1600, height: 2000, density: 360 }, customPresets),
    ).toBe("unfolded");
    // Built-in unfolded geometry must not match when unfolded was overridden in config.ini.
    expect(
      inferResizablePreset({ width: 1768, height: 2208, density: 420 }, customPresets),
    ).toBeNull();
    // Duplicate configured geometries are ambiguous and must return null.
    const dupPresets = parseResizableConfigs(
      "hw.resizable.configs = phone-0-1080-2400-420, foldable-1-1080-2400-420\n",
    );
    expect(
      inferResizablePreset({ width: 1080, height: 2400, density: 420 }, dupPresets),
    ).toBeNull();
    expect(rotationStepsClockwise(90, 0)).toBe(3);

    // First fold baseline wins as a single hinge unit over later posture reads.
    expect(
      mergeDefaultsRecords({ fold: "unfolded" }, { posture: "closed", rotation: 0 }),
    ).toEqual({ fold: "unfolded", rotation: 0 });

    const merged = mergeDeviceStateDefaults(
      { posture: "opened" },
      {
        width: 1080,
        height: 2092,
        physicalWidth: 1080,
        physicalHeight: 2092,
        density: 420,
        rotation: 0,
        deviceState: "CLOSED",
        displayPreset: null,
      },
      { fold: "unfolded", rotation: 90 },
    );
    expect(merged).toEqual({ posture: "opened", rotation: 0 });
  });
});

describe("android device-controls live fake-adb behavior (#355)", () => {
  it("folds, changes posture, rotates, and preserves app state on a foldable AVD", async () => {
    const fake = makeFakeSdk({
      profile: "foldable",
      width: 2208,
      height: 1840,
      density: 420,
      rotation: 0,
      deviceState: "OPENED",
      formDraft: "unsaved-checkout-draft",
      history: [],
    });

    const folded = await applyDeviceStateChange({
      serial: "emulator-5554",
      sdk: fake.sdk,
      change: { fold: "folded" },
      settleTimeoutMs: 50,
    });
    expect(folded.before.deviceState).toBe("OPENED");
    expect(folded.after.deviceState).toBe("CLOSED");
    expect(folded.after.width).toBe(1080);
    expect(folded.after.height).toBe(2092);
    expect(folded.defaults).toEqual({ posture: "opened" });

    const tabletop = await applyDeviceStateChange({
      serial: "emulator-5554",
      sdk: fake.sdk,
      change: { posture: "half-opened", rotation: 90 },
      settleTimeoutMs: 50,
    });
    expect(tabletop.after.deviceState).toBe("HALF_OPENED");
    expect(tabletop.after.rotation).toBe(90);
    // App state was never cleared by relaunching.
    expect(fake.readState().formDraft).toBe("unsaved-checkout-draft");

    const restored = await resetDeviceState({
      serial: "emulator-5554",
      sdk: fake.sdk,
      defaults: { posture: "opened", rotation: 0 },
      settleTimeoutMs: 50,
    });
    expect(restored.state.deviceState).toBe("OPENED");
    expect(restored.state.rotation).toBe(0);
    expect(restored.state.width).toBe(2208);
  });

  it("switches Resizable AVD display presets and resets cleanly", async () => {
    const fake = makeFakeSdk({
      profile: "resizable",
      width: 1080,
      height: 2400,
      density: 420,
      rotation: 0,
      deviceState: null,
      formDraft: "draft",
      history: [],
    });

    const tablet = await applyDeviceStateChange({
      serial: "emulator-5554",
      sdk: fake.sdk,
      change: { displayPreset: "tablet" },
      settleTimeoutMs: 50,
    });
    expect(tablet.after.width).toBe(1920);
    expect(tablet.after.height).toBe(1200);
    expect(tablet.after.density).toBe(320);
    expect(tablet.after.displayPreset).toBe("tablet");
    expect(tablet.defaults).toEqual({ displayPreset: "phone" });

    await resetDeviceState({
      serial: "emulator-5554",
      sdk: fake.sdk,
      defaults: tablet.defaults,
      settleTimeoutMs: 50,
    });
    const back = await getDeviceDisplayState({
      serial: "emulator-5554",
      sdk: fake.sdk,
    });
    expect(back.displayPreset).toBe("phone");
    expect(back.width).toBe(1080);
  });

  it("fails explicitly on unsupported operations and rolls back partial multi-field changes", async () => {
    const fake = makeFakeSdk({
      profile: "resizable",
      width: 1080,
      height: 2400,
      density: 420,
      rotation: 0,
      deviceState: null,
      formDraft: "draft",
      history: [],
    });

    await expect(
      applyDeviceStateChange({
        serial: "emulator-5554",
        sdk: fake.sdk,
        change: { displayPreset: "tablet", fold: "folded" },
        settleTimeoutMs: 50,
      }),
    ).rejects.toThrow(UnsupportedDeviceControlError);

    // Partial displayPreset change must have rolled back to phone.
    const afterFailure = await getDeviceDisplayState({
      serial: "emulator-5554",
      sdk: fake.sdk,
    });
    expect(afterFailure.displayPreset).toBe("phone");
    expect(afterFailure.width).toBe(1080);
  });

  it("resets device state in withDeviceState even when the check throws", async () => {
    const fake = makeFakeSdk({
      profile: "foldable",
      width: 2208,
      height: 1840,
      density: 420,
      rotation: 0,
      deviceState: "OPENED",
      formDraft: "draft",
      history: [],
    });

    await expect(
      withDeviceState(
        {
          serial: "emulator-5554",
          sdk: fake.sdk,
          change: { fold: "folded", rotation: 90 },
          settleTimeoutMs: 50,
        },
        async (applied) => {
          expect(applied.after.deviceState).toBe("CLOSED");
          expect(applied.after.rotation).toBe(90);
          throw new Error("assertion failed while folded");
        },
      ),
    ).rejects.toThrow("assertion failed while folded");

    const after = await getDeviceDisplayState({
      serial: "emulator-5554",
      sdk: fake.sdk,
    });
    expect(after.deviceState).toBe("OPENED");
    expect(after.rotation).toBe(0);
  });

  it("resets recorded session device defaults before emulator kill on destroyAndroidSession", async () => {
    const fake = makeFakeSdk({
      profile: "foldable",
      width: 2208,
      height: 1840,
      density: 420,
      rotation: 0,
      deviceState: "OPENED",
      formDraft: "draft",
      history: [],
    });
    const stateHome = makeTempDir("pickforge-devctrl-home-");
    const registryEnv = { PICKFORGE_HOME: stateHome };
    const record = await createSession(
      {
        type: "android",
        projectDir: stateHome,
        status: "running",
        android: {
          avdName: "pixel-fold",
          serial: "emulator-5554",
          consolePort: 5554,
        },
      },
      registryEnv,
    );

    const applied = await applyDeviceStateChange({
      serial: "emulator-5554",
      sdk: fake.sdk,
      change: { fold: "folded", rotation: 90 },
      settleTimeoutMs: 50,
    });
    await recordAndroidSessionDeviceDefaults(record.id, applied.defaults, registryEnv);
    expect(await getAndroidSessionDeviceDefaults(record.id, registryEnv)).toEqual({
      posture: "opened",
      rotation: 0,
    });
    expect(
      (await getSession(record.id, registryEnv))?.meta?.[ANDROID_DEVICE_DEFAULTS_META_KEY],
    ).toEqual({ posture: "opened", rotation: 0 });

    await destroyAndroidSession(record.id, registryEnv, { sdk: fake.sdk });

    const finalState = fake.readState();
    expect(finalState.deviceState).toBe("OPENED");
    expect(finalState.rotation).toBe(0);
    const killIdx = finalState.history.findIndex((h) => h.endsWith("emu kill"));
    const postureIdx = finalState.history.findIndex((h) => h.endsWith("emu posture 3"));
    expect(postureIdx).toBeGreaterThanOrEqual(0);
    expect(killIdx).toBeGreaterThan(postureIdx);

    // clearAndroidSessionDeviceDefaults on destroyed session is a safe no-op.
    await clearAndroidSessionDeviceDefaults(record.id, registryEnv);
  });

  it("rejects unknown displayPreset before mutating, rolls back failed multi-step rotation, and fails on settle timeout", async () => {
    const unknownFake = makeFakeSdk({
      profile: "resizable",
      width: 1111,
      height: 2222,
      density: 400,
      rotation: 0,
      deviceState: null,
      formDraft: "draft",
      history: [],
    });
    await expect(
      applyDeviceStateChange({
        serial: "emulator-5554",
        sdk: unknownFake.sdk,
        change: { displayPreset: "tablet" },
        settleTimeoutMs: 50,
      }),
    ).rejects.toThrow(UnsupportedDeviceControlError);
    expect(
      unknownFake.readState().history.some((line) => line.includes("resize-display")),
    ).toBe(false);

    // Rotation step 1 succeeds (0 -> 90), step 2 fails -> rolls back to 0.
    const rotateFailFake = makeFakeSdk({
      profile: "phone",
      width: 1080,
      height: 2400,
      density: 420,
      rotation: 0,
      deviceState: null,
      formDraft: "draft",
      history: [],
      failRotateOnStep: 2,
    });
    await expect(
      applyDeviceStateChange({
        serial: "emulator-5554",
        sdk: rotateFailFake.sdk,
        change: { rotation: 180 },
        settleTimeoutMs: 50,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow(UnsupportedDeviceControlError);
    expect(rotateFailFake.readState().rotation).toBe(0);

    // Frozen rotation causes single-step rotate to time out rather than return success.
    const frozenFake = makeFakeSdk({
      profile: "phone",
      width: 1080,
      height: 2400,
      density: 420,
      rotation: 0,
      deviceState: null,
      formDraft: "draft",
      history: [],
      freezeState: true,
    });
    await expect(
      applyDeviceStateChange({
        serial: "emulator-5554",
        sdk: frozenFake.sdk,
        change: { rotate: true },
        settleTimeoutMs: 30,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow(/Timed out waiting for Android device state to settle/i);
  });

  it("serializes concurrent session mutations and preserves both original default fields", async () => {
    const fake = makeFakeSdk({
      profile: "foldable",
      width: 2208,
      height: 1840,
      density: 420,
      rotation: 0,
      deviceState: "OPENED",
      formDraft: "draft",
      history: [],
    });
    const stateHome = makeTempDir("pickforge-devctrl-concurrent-");
    const registryEnv = { PICKFORGE_HOME: stateHome };
    const record = await createSession(
      {
        type: "android",
        projectDir: stateHome,
        status: "running",
        android: {
          avdName: "pixel-fold",
          serial: "emulator-5554",
          consolePort: 5554,
        },
      },
      registryEnv,
    );

    await Promise.all([
      mutateAndroidSessionDeviceState(
        record.id,
        { fold: "folded" },
        registryEnv,
        { sdk: fake.sdk, settleTimeoutMs: 100, pollIntervalMs: 10 },
      ),
      mutateAndroidSessionDeviceState(
        record.id,
        { rotation: 90 },
        registryEnv,
        { sdk: fake.sdk, settleTimeoutMs: 100, pollIntervalMs: 10 },
      ),
    ]);

    expect(await getAndroidSessionDeviceDefaults(record.id, registryEnv)).toEqual({
      posture: "opened",
      rotation: 0,
    });

    const resetRes = await resetAndroidSessionDeviceState(record.id, registryEnv, {
      sdk: fake.sdk,
      settleTimeoutMs: 100,
      pollIntervalMs: 10,
    });
    expect(resetRes.state.deviceState).toBe("OPENED");
    expect(resetRes.state.rotation).toBe(0);
    expect(await getAndroidSessionDeviceDefaults(record.id, registryEnv)).toBeUndefined();
  });

  it("handles lost console replies, missing baselines, and teardown reset failures safely (#355 R2)", async () => {
    // Missing rotation rejects combined { displayPreset, rotation } before resize runs.
    const noRotFake = makeFakeSdk({
      profile: "resizable",
      width: 1080,
      height: 2400,
      density: 420,
      rotation: 0,
      deviceState: null,
      formDraft: "draft",
      history: [],
      hideRotation: true,
    });
    await expect(
      applyDeviceStateChange({
        serial: "emulator-5554",
        sdk: noRotFake.sdk,
        change: { displayPreset: "tablet", rotation: 90 },
        settleTimeoutMs: 50,
      }),
    ).rejects.toThrow(UnsupportedDeviceControlError);
    expect(
      noRotFake.readState().history.some((line) => line.includes("resize-display")),
    ).toBe(false);

    // Unknown hinge posture rejects fold before sending emu fold.
    const noHingeFake = makeFakeSdk({
      profile: "foldable",
      width: 1080,
      height: 2092,
      density: 420,
      rotation: 0,
      deviceState: null,
      formDraft: "draft",
      history: [],
    });
    await expect(
      applyDeviceStateChange({
        serial: "emulator-5554",
        sdk: noHingeFake.sdk,
        change: { fold: "folded" },
        settleTimeoutMs: 50,
      }),
    ).rejects.toThrow(UnsupportedDeviceControlError);
    expect(
      noHingeFake.readState().history.some((line) => line.includes("emu fold")),
    ).toBe(false);

    // Lost console reply (adb fails after guest mutated) still rolls back to OPENED.
    const droppedFake = makeFakeSdk({
      profile: "foldable",
      width: 2208,
      height: 1840,
      density: 420,
      rotation: 0,
      deviceState: "OPENED",
      formDraft: "draft",
      history: [],
      dropReplyOn: { fold: true },
    });
    await expect(
      applyDeviceStateChange({
        serial: "emulator-5554",
        sdk: droppedFake.sdk,
        change: { fold: "folded" },
        settleTimeoutMs: 50,
      }),
    ).rejects.toThrow(/adb emu fold failed/);
    expect(droppedFake.readState().deviceState).toBe("OPENED");

    // Teardown reset failure on a writable live emulator aborts before emu kill and keeps defaults.
    const stuckFake = makeFakeSdk({
      profile: "foldable",
      width: 1080,
      height: 2092,
      density: 420,
      rotation: 0,
      deviceState: "CLOSED",
      formDraft: "draft",
      history: [],
      koOn: { posture: "reset rejected" },
    });
    const stateHome = makeTempDir("pickforge-devctrl-teardown-fail-");
    const registryEnv = { PICKFORGE_HOME: stateHome };
    const rec = await createSession(
      {
        type: "android",
        projectDir: stateHome,
        status: "running",
        android: {
          avdName: "pixel-fold",
          serial: "emulator-5554",
          consolePort: 5554,
        },
        meta: { [ANDROID_DEVICE_DEFAULTS_META_KEY]: { posture: "opened" } },
      },
      registryEnv,
    );
    await expect(
      destroyAndroidSession(rec.id, registryEnv, { sdk: stuckFake.sdk }),
    ).rejects.toThrow(/Failed to reset device state/);
    expect(stuckFake.readState().history.some((h) => h.endsWith("emu kill"))).toBe(
      false,
    );
    expect(await getAndroidSessionDeviceDefaults(rec.id, registryEnv)).toEqual({
      posture: "opened",
    });
  });

  it("requires observed posture during rollback/reset and restores side-effect rotation (#355 R3)", async () => {
    // If cmd device_state disappears after fold reply drops, rollback must NOT claim restored.
    const blindFake = makeFakeSdk({
      profile: "foldable",
      width: 2208,
      height: 1840,
      density: 420,
      rotation: 0,
      deviceState: "OPENED",
      formDraft: "draft",
      history: [],
      dropReplyOn: { fold: true },
      hideDeviceStateAfterFold: true,
    });
    const stateHome = makeTempDir("pickforge-devctrl-blind-");
    const registryEnv = { PICKFORGE_HOME: stateHome };
    const rec = await createSession(
      {
        type: "android",
        projectDir: stateHome,
        status: "running",
        android: {
          avdName: "pixel-fold",
          serial: "emulator-5554",
          consolePort: 5554,
        },
      },
      registryEnv,
    );
    await expect(
      mutateAndroidSessionDeviceState(
        rec.id,
        { fold: "folded" },
        registryEnv,
        { sdk: blindFake.sdk, settleTimeoutMs: 40, pollIntervalMs: 10 },
      ),
    ).rejects.toThrow(/rollback to prior device state also failed/);
    expect(await getAndroidSessionDeviceDefaults(rec.id, registryEnv)).toEqual({
      posture: "opened",
    });
    await expect(
      resetDeviceState({
        serial: "emulator-5554",
        sdk: blindFake.sdk,
        defaults: { posture: "opened" },
        settleTimeoutMs: 40,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow(/Timed out waiting for Android device state to settle/);

    // Combined posture + rotation: posture changes rotation to 270, then first rotate gets KO.
    // Rollback must restore BOTH posture (OPENED) and rotation (0).
    const sideEffectFake = makeFakeSdk({
      profile: "foldable",
      width: 2208,
      height: 1840,
      density: 420,
      rotation: 0,
      deviceState: "OPENED",
      formDraft: "draft",
      history: [],
      postureChangesRotationTo: 270,
      failRotateOnStep: 1,
    });
    await expect(
      applyDeviceStateChange({
        serial: "emulator-5554",
        sdk: sideEffectFake.sdk,
        change: { posture: "half-opened", rotation: 90 },
        settleTimeoutMs: 80,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow(UnsupportedDeviceControlError);
    expect(sideEffectFake.readState().deviceState).toBe("OPENED");
    expect(sideEffectFake.readState().rotation).toBe(0);

    // Combined posture + relative rotate: posture moves rotation 0 -> 270, then rotate moves 270 -> 0.
    // Settle must compare against 270 (pre-rotate), not 0 (batch start), and keep 0 in defaults.
    const relativeWrapFake = makeFakeSdk({
      profile: "foldable",
      width: 2208,
      height: 1840,
      density: 420,
      rotation: 0,
      deviceState: "OPENED",
      formDraft: "draft",
      history: [],
      postureChangesRotationTo: 270,
    });
    const wrapRes = await applyDeviceStateChange({
      serial: "emulator-5554",
      sdk: relativeWrapFake.sdk,
      change: { posture: "half-opened", rotate: true },
      settleTimeoutMs: 80,
      pollIntervalMs: 10,
    });
    expect(wrapRes.after.deviceState).toBe("HALF_OPENED");
    expect(wrapRes.after.rotation).toBe(0);
    expect(wrapRes.defaults).toEqual({ posture: "opened", rotation: 0 });

    // If rotation becomes unreadable after posture, relative rotate must fail without issuing rotate
    // and roll back both posture and pre-batch rotation.
    const blindRotFake = makeFakeSdk({
      profile: "foldable",
      width: 2208,
      height: 1840,
      density: 420,
      rotation: 0,
      deviceState: "OPENED",
      formDraft: "draft",
      history: [],
      postureChangesRotationTo: 270,
      hideRotationAfterPosture: true,
    });
    await expect(
      applyDeviceStateChange({
        serial: "emulator-5554",
        sdk: blindRotFake.sdk,
        change: { posture: "half-opened", rotate: true },
        settleTimeoutMs: 80,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow(UnsupportedDeviceControlError);
    expect(blindRotFake.readState().deviceState).toBe("OPENED");
    expect(blindRotFake.readState().rotation).toBe(0);
  });
});
