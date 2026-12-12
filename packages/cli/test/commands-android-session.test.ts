import fs from "node:fs";
import path from "node:path";
import { globalConfigPath } from "@pickforge/lab-core";
import { describe, expect, it } from "vitest";
import { holdTestPortLock } from "../../android/test/port-lock.js";
import { AUTO_MIN_CONSOLE_PORT, isConsolePortPairFree } from "@pickforge/lab-android";
import {
  adbLogLines,
  makeEnv,
  makeFakeAndroidSdk,
  makeProjectDir,
  parseJson,
  runCli,
} from "./commands-harness.js";

/** The serial automatic allocation should pick: the first free pair from the floor. */
async function expectedAutoSerial(): Promise<string> {
  let port = AUTO_MIN_CONSOLE_PORT;
  // A real emulator on this host can hold the floor; the allocator skips it.
  while (!(await isConsolePortPairFree(port))) port += 2;
  return `emulator-${port}`;
}

describe("pickforge-lab android session lifecycle (fake sdk)", () => {
  // `android start` without --port probes from the 5556 floor. Another run of
  // this file probes the same ports, so hold a host-wide lock (#306).
  holdTestPortLock("auto-floor");

  it(
    "starts an emulator session, resolves it implicitly, and destroys it",
    async () => {
      const { sdk, adbLog, pidFile } = makeFakeAndroidSdk();
      const env = makeEnv({ extra: { ANDROID_HOME: sdk } });
      const projectDir = makeProjectDir();
      const autoSerial = await expectedAutoSerial();

      const started = await runCli(
        ["android", "start", "--json", "--project-dir", projectDir],
        env,
      );
      expect(started.code).toBe(0);
      const startReport = parseJson(started);
      expect(startReport.ok).toBe(true);
      const session = startReport.sessions[0];
      expect(session.id).toMatch(/^andr-[0-9a-f]+$/);
      expect(session.type).toBe("android");
      expect(session.avdName).toBe("pickforge-avd");
      expect(session.serial).toBe(autoSerial);

      const tap = await runCli(
        ["android", "tap", "10", "20", "--json", "--project-dir", projectDir],
        env,
      );
      expect(tap.code).toBe(0);
      expect(parseJson(tap).sessionId).toBe(session.id);
      expect(adbLogLines(adbLog)).toContain(
        `-s ${autoSerial} shell input tap 10 20`,
      );

      const status = parseJson(
        await runCli(["session", "status", session.id, "--json"], env),
      );
      expect(status.sessions[0].android.emulatorAlive).toBe(true);
      expect(status.sessions[0].android.serial).toBe(autoSerial);

      const destroyed = await runCli(
        ["session", "destroy", session.id, "--json"],
        env,
      );
      expect(destroyed.code).toBe(0);
      expect(parseJson(destroyed).destroyed).toEqual([session.id]);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(() => process.kill(pid, 0)).toThrow();

      const after = await runCli(["session", "status", "--json"], env);
      expect(parseJson(after).sessions).toEqual([]);
    },
    60_000,
  );

  it(
    "passes --cold-boot and --read-only through to the emulator and the summary",
    async () => {
      const { sdk, emulatorArgsLog } = makeFakeAndroidSdk();
      const env = makeEnv({ extra: { ANDROID_HOME: sdk } });
      const projectDir = makeProjectDir();

      const started = await runCli(
        [
          "session",
          "create",
          "--type",
          "android",
          "--cold-boot",
          "--read-only",
          "--json",
          "--project-dir",
          projectDir,
        ],
        env,
      );
      expect(started.code).toBe(0);
      const session = parseJson(started).sessions[0];
      expect(session.bootMode).toBe("cold");
      expect(session.readOnly).toBe(true);
      const emulatorArgs = fs.readFileSync(emulatorArgsLog, "utf8");
      expect(emulatorArgs).toContain("-no-snapshot-load");
      expect(emulatorArgs).toContain("-read-only");

      const status = parseJson(
        await runCli(["session", "status", session.id, "--json"], env),
      );
      expect(status.sessions[0].android.bootMode).toBe("cold");
      expect(status.sessions[0].android.readOnly).toBe(true);

      const destroyed = await runCli(
        ["session", "destroy", session.id, "--json"],
        env,
      );
      expect(destroyed.code).toBe(0);
    },
    60_000,
  );

  it(
    "reports a missing AVD before spawning the emulator",
    async () => {
      const { sdk, emulatorArgsLog } = makeFakeAndroidSdk();
      const env = makeEnv({ extra: { ANDROID_HOME: sdk } });
      const projectDir = makeProjectDir();

      const result = await runCli(
        [
          "android",
          "start",
          "--avd-name",
          "absent-avd",
          "--json",
          "--project-dir",
          projectDir,
        ],
        env,
      );
      expect(result.code).toBe(1);
      const report = parseJson(result);
      expect(report.ok).toBe(false);
      expect(report.errors.join("\n")).toMatch(
        /AVD "absent-avd" not found[^\n]*\[avd-missing\][^\n]*available AVDs in [^\n]*: pickforge-avd/,
      );
      expect(fs.existsSync(emulatorArgsLog)).toBe(false);
      const after = await runCli(["session", "status", "--json"], env);
      expect(parseJson(after).sessions[0].status).toBe("error");
    },
    60_000,
  );

  it(
    "ignores auto viewer mode for Android-only sessions but rejects an explicit viewer",
    async () => {
      const { sdk } = makeFakeAndroidSdk();
      const env = makeEnv({ extra: { ANDROID_HOME: sdk } });
      const projectDir = makeProjectDir();
      const configPath = globalConfigPath(env);
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({ viewer: { mode: "auto" } }));

      const automatic = await runCli(
        ["session", "create", "--type", "android", "--json"],
        env,
        projectDir,
      );
      expect(automatic.code).toBe(0);
      const automaticReport = parseJson(automatic);
      expect(automaticReport.sessions[0].type).toBe("android");
      expect(automaticReport.viewer).toBeUndefined();

      const explicit = await runCli(
        ["session", "create", "--type", "android", "--viewer", "--json"],
        env,
        projectDir,
      );
      expect(explicit.code).toBe(1);
      expect(parseJson(explicit).errors.join("\n")).toContain(
        "--viewer requires a desktop-capable session type",
      );
    },
    60_000,
  );
});
