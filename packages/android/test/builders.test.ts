import { describe, expect, it } from "vitest";
import {
  buildCreateAvdArgs,
  buildEmulatorArgs,
  buildLaunchAppArgs,
  buildLogcatArgs,
  buildPidofArgs,
  buildPowerDumpArgs,
  buildResolveLauncherArgs,
  buildTapArgs,
  buildTypeTextArgs,
  parseAdbDevices,
  parseResolvedLauncher,
  parseScreenInteractive,
  parseEmulatorListAvds,
  pickConsolePort,
} from "../src/index.js";

const SERIAL = "emulator-5554";
const HOSTILE = ["; rm -rf /", "$(reboot)", "`id`", "&& cat /etc/passwd"];

describe("buildCreateAvdArgs", () => {
  it("rejects hostile avd names and system images", () => {
    for (const value of HOSTILE) {
      expect(() =>
        buildCreateAvdArgs({
          name: value,
          systemImage: "system-images;android-34;default;x86_64",
        }),
      ).toThrow(/Invalid AVD name/);
      expect(() =>
        buildCreateAvdArgs({ name: "ok", systemImage: value }),
      ).toThrow(/Invalid system image/);
    }
    expect(() =>
      buildCreateAvdArgs({
        name: "ok",
        systemImage: "system-images;android-34;default;x86_64",
        device: "--injected",
      }),
    ).toThrow(/Invalid device profile/);
  });
});

describe("buildEmulatorArgs", () => {
  it("adds the cold boot and read-only flags only when asked", () => {
    expect(buildEmulatorArgs({ avdName: "pickforge-avd", port: 5556 })).not.toContain(
      "-no-snapshot-load",
    );
    expect(
      buildEmulatorArgs({
        avdName: "pickforge-avd",
        port: 5556,
        coldBoot: true,
        readOnly: true,
      }),
    ).toEqual([
      "-avd",
      "pickforge-avd",
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      "-port",
      "5556",
      "-no-snapshot-load",
      "-read-only",
    ]);
  });

  it("rejects hostile avd names and invalid ports", () => {
    for (const value of HOSTILE) {
      expect(() => buildEmulatorArgs({ avdName: value })).toThrow(
        /Invalid AVD name/,
      );
    }
    expect(() => buildEmulatorArgs({ avdName: "a", port: 5555 })).toThrow(
      /even integer/,
    );
    expect(() => buildEmulatorArgs({ avdName: "a", port: 80 })).toThrow(
      /Invalid console port/,
    );
  });
});

describe("emulator serial and port helpers", () => {
  it("picks the first free automatic even console port", () => {
    expect(pickConsolePort([])).toBe(5556);
    expect(pickConsolePort(["emulator-5554", "emulator-5556"])).toBe(5558);
    expect(pickConsolePort(["emulator-5554", "0123456789ABCDEF"])).toBe(5556);
  });

  it("throws when all automatic console ports are taken", () => {
    const used: string[] = [];
    for (let port = 5556; port <= 5682; port += 2) {
      used.push(`emulator-${port}`);
    }
    expect(() => pickConsolePort(used)).toThrow(/No free emulator console port/);
  });
});

describe("adb arg builders", () => {
  it("parses the resolved launcher component and rejects foreign or hostile output", () => {
    expect(
      parseResolvedLauncher(
        "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\ncom.example.app/.MainActivity\n",
        "com.example.app",
      ),
    ).toBe(".MainActivity");
    expect(
      parseResolvedLauncher("com.example.app/com.example.app.Main$Entry", "com.example.app"),
    ).toBe("com.example.app.Main$Entry");
    expect(parseResolvedLauncher("No activity found", "com.example.app")).toBeUndefined();
    expect(parseResolvedLauncher("", "com.example.app")).toBeUndefined();
    expect(
      parseResolvedLauncher("com.other.app/.MainActivity", "com.example.app"),
    ).toBeUndefined();
    expect(
      parseResolvedLauncher("com.example.app/.Main;rm -rf /", "com.example.app"),
    ).toBeUndefined();
  });

  it("builds dumpsys power args and parses interactive screen state across Android formats (#386)", () => {
    expect(buildPowerDumpArgs(SERIAL)).toEqual(["-s", SERIAL, "shell", "dumpsys", "power"]);
    expect(parseScreenInteractive("  mInteractive=true\n")).toBe(true);
    expect(parseScreenInteractive("  mInteractive=false\n")).toBe(false);
    expect(parseScreenInteractive("  mGlobalWakefulness=Awake\n  Display Power: state=ON\n")).toBe(
      true,
    );
    expect(
      parseScreenInteractive("  mGlobalWakefulness=Asleep\n  mWakefulness=Awake\n"),
    ).toBe(false);
    expect(parseScreenInteractive("  mWakefulness=Asleep\n  Display Power: state=OFF\n")).toBe(
      false,
    );
    expect(parseScreenInteractive("  mWakefulness=Dozing\n")).toBe(false);
    expect(parseScreenInteractive("  mWakefulness=Awake\n  Display Power: state=OFF\n")).toBe(
      false,
    );
    expect(parseScreenInteractive("  Display Power: state=ON\n")).toBe(true);
    expect(parseScreenInteractive("  Display Power: state=DOZE\n")).toBe(false);
    expect(parseScreenInteractive("  mScreenOn=true\n")).toBe(true);
    expect(parseScreenInteractive("  mScreenOn=false\n")).toBe(false);
    expect(parseScreenInteractive("")).toBeUndefined();
    expect(parseScreenInteractive("unrelated output")).toBeUndefined();
  });

  it("rejects hostile package names, activities, and serials", () => {
    for (const value of HOSTILE) {
      expect(() => buildLaunchAppArgs(SERIAL, value, ".MainActivity")).toThrow(
        /Invalid package name/,
      );
      expect(() => buildResolveLauncherArgs(SERIAL, value)).toThrow(
        /Invalid package name/,
      );
      expect(() => buildPidofArgs(SERIAL, value)).toThrow(/Invalid package name/);
      expect(() => buildLaunchAppArgs(SERIAL, "com.example.app", value)).toThrow(
        /Invalid activity/,
      );
      expect(() => buildTapArgs(value, 1, 2)).toThrow(/Invalid device serial/);
    }
    expect(() => buildLaunchAppArgs(SERIAL, "singleword", ".MainActivity")).toThrow(
      /Invalid package name/,
    );
  });
});

describe("android input text escaping", () => {
  it("rejects empty text and control characters", () => {
    expect(() => buildTypeTextArgs(SERIAL, "")).toThrow(/non-empty/);
    expect(() => buildTypeTextArgs(SERIAL, "line\nbreak")).toThrow(
      /control characters/,
    );
  });

  it("rejects non-ASCII text with an actionable error", () => {
    expect(() => buildTypeTextArgs(SERIAL, "héllo")).toThrow(/non-ASCII/);
    expect(() => buildTypeTextArgs(SERIAL, "emoji \u{1f600}")).toThrow(
      /non-ASCII/,
    );
  });

  it("keeps a literal percent intact and rejects an untypeable raw %s", () => {
    expect(buildTypeTextArgs(SERIAL, "100%done")[5]).toBe("100%done");
    expect(buildTypeTextArgs(SERIAL, "50% off")[5]).toBe("50%%soff");
    expect(() => buildTypeTextArgs(SERIAL, "100%size")).toThrow(/typeText/);
  });
});

describe("logcat arg building", () => {
  it("supports custom line counts and filterspecs", () => {
    expect(buildLogcatArgs(SERIAL, { lines: 50, filter: "ActivityManager:I *:S" })).toEqual([
      "-s",
      SERIAL,
      "logcat",
      "-d",
      "-t",
      "50",
      "ActivityManager:I",
      "*:S",
    ]);
  });
});

describe("parseAdbDevices", () => {
  it("parses serials and states", () => {
    const output = [
      "List of devices attached",
      "emulator-5554\tdevice",
      "emulator-5556\toffline",
      "R58M123ABC\tunauthorized",
      "* daemon started successfully *",
      "",
    ].join("\n");
    expect(parseAdbDevices(output)).toEqual([
      { serial: "emulator-5554", state: "device" },
      { serial: "emulator-5556", state: "offline" },
      { serial: "R58M123ABC", state: "unauthorized" },
    ]);
  });
});

describe("parseEmulatorListAvds", () => {
  it("keeps avd names and drops emulator log noise", () => {
    const output = [
      "INFO    | Storing crashdata in: /tmp/android-x/emu-crash.db",
      "pickforge-avd",
      "Pixel_5_API_34",
      "",
    ].join("\n");
    expect(parseEmulatorListAvds(output)).toEqual(["pickforge-avd", "Pixel_5_API_34"]);
  });
});
