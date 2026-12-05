import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  classifyEmulatorLog,
  detectBootMode,
  LOG_TAIL_LINES,
  readLogTail,
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-android-diag-"));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("classifyEmulatorLog", () => {
  it("maps each known emulator failure line to one distinct kind", () => {
    const cases: Array<[string, string]> = [
      ["ERROR        | Unknown AVD name [x], use -list-avds to see valid list.", "avd-missing"],
      [
        "ERROR        | Running multiple emulators with the same AVD is an experimental feature.Please use -read-only flag to enable this feature.",
        "avd-in-use",
      ],
      ["ERROR        | console port 5556 is already in use", "port-collision"],
      ["ERROR        | bind: address already in use", "port-collision"],
      ["ERROR        | snapshot default_boot: L1 table entry corrupted", "snapshot"],
      ["ERROR        | Failed to load snapshot 'default_boot'", "snapshot"],
      ["ERROR        | x86_64 emulation currently requires hardware acceleration!", "kvm"],
      ["ERROR        | /dev/kvm: permission denied", "kvm"],
      ["INFO         | boring line", "process-exit"],
    ];
    for (const [line, kind] of cases) {
      expect(classifyEmulatorLog([line]).kind, line).toBe(kind);
    }
    expect(classifyEmulatorLog([]).kind).toBe("process-exit");
    expect(classifyEmulatorLog([]).hint).toBeUndefined();
    expect(classifyEmulatorLog(["Unknown AVD name [x]"]).hint).toContain("ANDROID_AVD_HOME");
  });

  it("does not mistake the emulator's normal snapshot chatter for a failure", () => {
    expect(
      classifyEmulatorLog([
        "INFO         | Loading snapshot 'default_boot'...",
        "INFO         | Successfully loaded snapshot 'default_boot'",
      ]).kind,
    ).toBe("process-exit");
  });
});

describe("detectBootMode", () => {
  it("reads warm, cold, and unknown from the log and honours a forced cold boot", () => {
    expect(detectBootMode(["INFO         | Loading snapshot 'default_boot'..."])).toBe("warm");
    expect(
      detectBootMode([
        "INFO         | Loading snapshot 'default_boot'...",
        "WARNING      | The emulator is performing a cold boot because the saved state could not be loaded. Reason: x",
      ]),
    ).toBe("cold");
    expect(detectBootMode(["INFO         | Monitoring duration of emulator setup."])).toBe(
      "unknown",
    );
    expect(detectBootMode(["INFO         | Loading snapshot 'default_boot'..."], true)).toBe(
      "cold",
    );
  });
});

describe("readLogTail", () => {
  it("returns the last lines, drops blanks, redacts secrets, and tolerates a missing file", () => {
    const logPath = path.join(tmpRoot, "emulator.log");
    const lines: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      lines.push(`line ${i}`, "");
    }
    lines.push("INFO | sending token=sk-live-abcdefghijklmnopqrstuvwxyz0123456789");
    fs.writeFileSync(logPath, lines.join("\n"));
    const tail = readLogTail(logPath);
    expect(tail).toHaveLength(LOG_TAIL_LINES);
    expect(tail[0]).toBe(`line ${100 - LOG_TAIL_LINES + 1}`);
    expect(tail.at(-1)).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(tail.every((line) => line !== "")).toBe(true);
    expect(readLogTail(logPath, 2)).toHaveLength(2);
    expect(readLogTail(path.join(tmpRoot, "absent.log"))).toEqual([]);
    expect(readLogTail(undefined)).toEqual([]);
  });

  it("reads only the end of a large log", () => {
    const logPath = path.join(tmpRoot, "large.log");
    const filler = `${"x".repeat(1_000)}\n`.repeat(200);
    fs.writeFileSync(logPath, `${filler}final line\n`);
    const tail = readLogTail(logPath, 1);
    expect(tail).toEqual(["final line"]);
  });
});
