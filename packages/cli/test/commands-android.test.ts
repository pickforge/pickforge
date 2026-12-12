import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cliSpawnTimeout } from "./spawn-timeout.js";
import {
  FAKE_SERIAL,
  PLANTED_TOKEN,
  PNG_MAGIC,
  adbLogLines,
  fakeAdbEnv,
  fakeReadyAdbEnv,
  makeEnv,
  makeProjectDir,
  parseJson,
  runCli,
  tmpDir,
} from "./commands-harness.js";

describe("pickforge-lab android (fake adb)", () => {
  it("threads the serial through install-apk", async () => {
    const { env, adbLog } = fakeAdbEnv();
    const apk = path.join(tmpDir, "app.apk");
    fs.writeFileSync(apk, "apk");
    const result = await runCli(
      ["android", "install-apk", apk, "--serial", FAKE_SERIAL, "--json"],
      env,
    );
    expect(result.code).toBe(0);
    expect(parseJson(result).apkPath).toBe(apk);
    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} install -r ${apk}`,
    ]);
  });

  it("launches apps through the resolved launcher activity and am start -W", async () => {
    const { env, adbLog } = fakeAdbEnv();
    const resolved = await runCli(
      [
        "android",
        "launch-app",
        "com.example.app",
        "--serial",
        FAKE_SERIAL,
        "--json",
      ],
      env,
    );
    expect(resolved.code).toBe(0);
    expect(parseJson(resolved)).toMatchObject({
      packageName: "com.example.app",
      component: "com.example.app/.MainActivity",
      pid: 4242,
      launchState: "COLD",
    });
    const activity = await runCli(
      [
        "android",
        "launch-app",
        "com.example.app",
        "--activity",
        ".MainActivity",
        "--serial",
        FAKE_SERIAL,
        "--json",
      ],
      env,
    );
    expect(activity.code).toBe(0);
    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} shell cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER com.example.app`,
      `-s ${FAKE_SERIAL} shell dumpsys power`,
      `-s ${FAKE_SERIAL} shell am start -W -n com.example.app/.MainActivity`,
      `-s ${FAKE_SERIAL} shell pidof com.example.app`,
      `-s ${FAKE_SERIAL} shell dumpsys power`,
      `-s ${FAKE_SERIAL} shell am start -W -n com.example.app/.MainActivity`,
      `-s ${FAKE_SERIAL} shell pidof com.example.app`,
    ]);
  }, cliSpawnTimeout(2));

  it("waits for guest ready before install and launch when --wait-ready is set", async () => {
    const { env, adbLog } = fakeReadyAdbEnv();
    const apk = path.join(tmpDir, "app.apk");
    fs.writeFileSync(apk, "apk");
    const installed = await runCli(
      [
        "android",
        "install-apk",
        apk,
        "--serial",
        FAKE_SERIAL,
        "--wait-ready",
        "5",
        "--json",
      ],
      env,
    );
    expect(installed.code).toBe(0);
    expect(parseJson(installed).guestReady).toMatchObject({
      kind: "guest-ready",
      serial: FAKE_SERIAL,
      lmkQuietS: null,
      quietNeedS: 30,
      boundMs: 5000,
    });
    expect(installed.stderr).toContain(
      `guest ready on ${FAKE_SERIAL}: lowmemorykiller quiet never`,
    );
    const launched = await runCli(
      [
        "android",
        "launch-app",
        "com.example.app",
        "--serial",
        FAKE_SERIAL,
        "--wait-ready",
        "5",
        "--json",
      ],
      env,
    );
    expect(launched.code).toBe(0);
    expect(parseJson(launched)).toMatchObject({
      packageName: "com.example.app",
      pid: 4242,
      guestReady: { kind: "guest-ready", lmkQuietS: null },
    });
    const lines = adbLogLines(adbLog);
    expect(lines.filter((line) => line.includes("date +%s"))).toHaveLength(2);
    expect(
      lines.filter((line) => line.includes("logcat -d -v epoch")),
    ).toHaveLength(2);
    const installAt = lines.findIndex((line) => line.includes("install -r"));
    const startAt = lines.findIndex((line) => line.includes("am start"));
    expect(installAt).toBeGreaterThan(1);
    expect(startAt).toBeGreaterThan(installAt);
    expect(lines.slice(startAt)).toEqual([
      `-s ${FAKE_SERIAL} shell am start -W -n com.example.app/.MainActivity`,
      `-s ${FAKE_SERIAL} shell pidof com.example.app`,
    ]);
  }, cliSpawnTimeout(2));

  it("fails closed with guest-not-ready and does not install or launch", async () => {
    const { env, adbLog } = fakeReadyAdbEnv({
      logcat: "999.0  1  1 I lowmemorykiller: Kill 'app' (9)",
    });
    const apk = path.join(tmpDir, "app.apk");
    fs.writeFileSync(apk, "apk");
    const installed = await runCli(
      [
        "android",
        "install-apk",
        apk,
        "--serial",
        FAKE_SERIAL,
        "--wait-ready",
        "1",
        "--json",
      ],
      env,
    );
    expect(installed.code).toBe(1);
    expect(parseJson(installed).errors.join("\n")).toContain(
      "[guest-not-ready]",
    );
    expect(parseJson(installed).errors.join("\n")).toContain(
      "this action was not started",
    );
    expect(installed.stderr).toContain("waiting for guest ready");
    const launched = await runCli(
      [
        "android",
        "launch-app",
        "com.example.app",
        "--serial",
        FAKE_SERIAL,
        "--wait-ready",
        "1",
        "--json",
      ],
      env,
    );
    expect(launched.code).toBe(1);
    expect(parseJson(launched).errors.join("\n")).toContain(
      "[guest-not-ready]",
    );
    expect(adbLogLines(adbLog).join("\n")).not.toMatch(/install -r|am start/);
  }, cliSpawnTimeout(2));

  it(
    "taps, types, and presses back/home with exact adb argv",
    async () => {
      const { env, adbLog } = fakeAdbEnv();
      for (const args of [
        ["android", "tap", "100", "200"],
        ["android", "type", "hello world"],
        ["android", "back"],
        ["android", "home"],
      ]) {
        const result = await runCli(
          [...args, "--serial", FAKE_SERIAL, "--json"],
          env,
        );
        expect(result.code).toBe(0);
      }
      expect(adbLogLines(adbLog)).toEqual([
        `-s ${FAKE_SERIAL} shell input tap 100 200`,
        `-s ${FAKE_SERIAL} shell input text hello%sworld`,
        `-s ${FAKE_SERIAL} shell input keyevent KEYCODE_BACK`,
        `-s ${FAKE_SERIAL} shell input keyevent KEYCODE_HOME`,
      ]);
    },
    cliSpawnTimeout(4),
  );

  it(
    "swipes with exact adb argv and rejects out-of-range values",
    async () => {
      const { env, adbLog } = fakeAdbEnv();
      const ok = await runCli(
        ["android", "swipe", "160", "500", "160", "120", "--serial", FAKE_SERIAL, "--json"],
        env,
      );
      expect(ok.code).toBe(0);
      expect(parseJson(ok)).toMatchObject({
        serial: FAKE_SERIAL,
        fromX: 160,
        fromY: 500,
        toX: 160,
        toY: 120,
      });
      const timed = await runCli(
        ["android", "swipe", "5", "6", "5", "6", "800", "--serial", FAKE_SERIAL],
        env,
      );
      expect(timed.code).toBe(0);
      expect(timed.stdout).toContain(`swiped (5, 6) to (5, 6) on ${FAKE_SERIAL}`);
      for (const args of [
        ["1", "2", "3", "16384"],
        ["1", "2", "3", "4", "10001"],
        ["-1", "2", "3", "4"],
      ]) {
        const bad = await runCli(
          ["android", "swipe", ...args, "--serial", FAKE_SERIAL, "--json"],
          env,
        );
        expect(bad.code).not.toBe(0);
      }
      expect(adbLogLines(adbLog)).toEqual([
        `-s ${FAKE_SERIAL} shell input swipe 160 500 160 120`,
        `-s ${FAKE_SERIAL} shell input swipe 5 6 5 6 800`,
      ]);
    },
    cliSpawnTimeout(5),
  );

  it("screenshots the device into a run directory", async () => {
    const { env, adbLog } = fakeAdbEnv();
    const projectDir = makeProjectDir();
    const result = await runCli(
      [
        "android",
        "screenshot",
        "--serial",
        FAKE_SERIAL,
        "--project-dir",
        projectDir,
        "--json",
      ],
      env,
    );
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.runId).toMatch(/-android/);
    const data = fs.readFileSync(report.path);
    expect(data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)).toBe(true);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(report.runDir, "manifest.json"), "utf8"),
    );
    expect(manifest.status).toBe("completed");
    expect(manifest.artifacts[0].type).toBe("screenshot");
    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} exec-out screencap -p`,
    ]);
  });

  it("dumps the compact ui tree by default with density and supports --raw, --max-chars, and --out (#384)", async () => {
    const { env, adbLog } = fakeAdbEnv();
    const result = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL],
      env,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("density: 420 dpi");
    expect(result.stdout).toContain('node "token=[REDACTED]"');
    expect(result.stdout).not.toContain("<hierarchy");
    expect(result.stdout).not.toContain(PLANTED_TOKEN);

    const json = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL, "--json"],
      env,
    );
    expect(json.code).toBe(0);
    const jsonReport = parseJson(json);
    expect(jsonReport).toMatchObject({
      ok: true,
      format: "compact",
      density: 420,
      nodes: 1,
      keptNodes: 1,
      totalNodes: 1,
      truncated: false,
      empty: false,
      tree: 'node "token=[REDACTED]"',
    });
    expect(jsonReport.xml).toBeUndefined();

    const rawPlain = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL, "--raw"],
      env,
    );
    expect(rawPlain.code).toBe(0);
    expect(rawPlain.stdout).toContain("<hierarchy");
    expect(rawPlain.stdout).toContain("</hierarchy>");
    expect(rawPlain.stdout).toContain("[REDACTED]");
    expect(rawPlain.stdout).not.toContain(PLANTED_TOKEN);
    expect(rawPlain.stderr).toContain("density: 420 dpi");

    const rawJson = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL, "--raw", "--json"],
      env,
    );
    expect(rawJson.code).toBe(0);
    const rawReport = parseJson(rawJson);
    expect(rawReport).toMatchObject({
      ok: true,
      format: "raw",
      density: 420,
      truncated: false,
    });
    expect(rawReport.xml).toContain("[REDACTED]");
    expect(rawReport.xml).toContain("</hierarchy>");
    expect(rawReport.xml).not.toContain(PLANTED_TOKEN);
    expect(rawReport.totalChars).toBe(rawReport.xml.length);

    const outCompact = path.join(tmpDir, "ui.txt");
    const compactFile = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL, "--out", outCompact, "--json"],
      env,
    );
    expect(compactFile.code).toBe(0);
    expect(parseJson(compactFile)).toMatchObject({
      ok: true,
      format: "compact",
      density: 420,
      truncated: false,
      path: outCompact,
    });
    expect(fs.readFileSync(outCompact, "utf8").trim()).toBe('node "token=[REDACTED]"');

    const outRaw = path.join(tmpDir, "ui.xml");
    const fileResult = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL, "--raw", "--out", outRaw, "--json"],
      env,
    );
    expect(fileResult.code).toBe(0);
    expect(parseJson(fileResult)).toMatchObject({
      ok: true,
      format: "raw",
      density: 420,
      truncated: false,
      path: outRaw,
    });
    const fileContents = fs.readFileSync(outRaw, "utf8");
    expect(fileContents).toContain("<hierarchy");
    expect(fileContents).toContain("</hierarchy>");
    expect(fileContents).toContain("[REDACTED]");
    expect(fileContents).not.toContain(PLANTED_TOKEN);

    const oneDump = [
      `-s ${FAKE_SERIAL} shell uiautomator dump /sdcard/pickforge-lab-ui.xml`,
      `-s ${FAKE_SERIAL} exec-out cat /sdcard/pickforge-lab-ui.xml`,
      `-s ${FAKE_SERIAL} shell rm -f /sdcard/pickforge-lab-ui.xml`,
      `-s ${FAKE_SERIAL} shell wm density`,
    ];
    expect(adbLogLines(adbLog)).toEqual([
      ...oneDump,
      ...oneDump,
      ...oneDump,
      ...oneDump,
      ...oneDump,
      ...oneDump,
    ]);
  }, cliSpawnTimeout(6));

  it("rejects out-of-range --max-chars before any adb call and reports truncation (#384)", async () => {
    const { env, adbLog } = fakeAdbEnv();
    const tiny = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL, "--max-chars", "10", "--json"],
      env,
    );
    expect(tiny.code).toBe(1);
    expect(parseJson(tiny).errors.join("\n")).toMatch(/Invalid maxChars 10/);
    expect(adbLogLines(adbLog)).toEqual([]);

    const bigXml = path.join(tmpDir, "big-ui.xml");
    const items = Array.from(
      { length: 80 },
      (_, i) => `<node class="android.widget.TextView" text="Row number ${i} sample text" bounds="[0,${i * 10}][320,${(i + 1) * 10}]" />`,
    ).join("");
    fs.writeFileSync(bigXml, `<?xml version="1.0"?><hierarchy rotation="0">${items}</hierarchy>`);
    const bigEnv = makeEnv({
      bins: {
        adb: [
          'PATH="/usr/bin:/bin:$PATH"',
          'case "$*" in',
          '  *"uiautomator dump"*) echo dumped ;;',
          `  *"cat /sdcard/pickforge-lab-ui.xml"*) cat '${bigXml}' ;;`,
          '  *"wm density"*) echo "Physical density: 320" ;;',
          "esac",
          "exit 0",
        ].join("\n"),
      },
    });
    const compactTrunc = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL, "--max-chars", "1000", "--json"],
      bigEnv,
    );
    expect(compactTrunc.code).toBe(0);
    const compactReport = parseJson(compactTrunc);
    expect(compactReport).toMatchObject({
      ok: true,
      format: "compact",
      density: 320,
      truncated: true,
      keptNodes: 80,
      totalNodes: 80,
    });
    expect(compactReport.nodes).toBeLessThan(80);
    expect(compactReport.tree.length).toBeLessThanOrEqual(1_000);
    expect(compactReport.tree).toContain("Raise --max-chars to see the rest.");

    const rawTruncPlain = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL, "--raw", "--max-chars", "1000"],
      bigEnv,
    );
    expect(rawTruncPlain.code).toBe(0);
    expect(rawTruncPlain.stdout.trimEnd().length).toBe(1_000);
    expect(rawTruncPlain.stderr).toContain("density: 320 dpi");
    expect(rawTruncPlain.stderr).toContain("Raise --max-chars to see the rest.");

    const rawTrunc = await runCli(
      ["android", "ui-tree", "--serial", FAKE_SERIAL, "--raw", "--max-chars", "1000", "--json"],
      bigEnv,
    );
    expect(rawTrunc.code).toBe(0);
    const rawReport = parseJson(rawTrunc);
    expect(rawReport).toMatchObject({
      ok: true,
      format: "raw",
      density: 320,
      truncated: true,
    });
    expect(rawReport.xml.length).toBe(1_000);
    expect(rawReport.totalChars).toBeGreaterThan(1_000);
  }, cliSpawnTimeout(4));

  it("redacts secrets from logcat output", async () => {
    const { env, adbLog } = fakeAdbEnv();
    const result = await runCli(
      ["android", "logcat", "--serial", FAKE_SERIAL],
      env,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("[REDACTED]");
    expect(result.stdout).not.toContain("ghp_");
    expect(result.stdout).toContain("I/App( 123): started");

    const limited = await runCli(
      ["android", "logcat", "--serial", FAKE_SERIAL, "--lines", "50", "--json"],
      env,
    );
    expect(limited.code).toBe(0);
    const report = parseJson(limited);
    expect(report.output).toContain("[REDACTED]");
    expect(report.output).not.toContain("ghp_");

    const cleared = await runCli(
      ["android", "logcat", "--serial", FAKE_SERIAL, "--clear", "--json"],
      env,
    );
    expect(cleared.code).toBe(0);
    expect(parseJson(cleared).cleared).toBe(true);

    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} logcat -d -t 500`,
      `-s ${FAKE_SERIAL} logcat -d -t 50`,
      `-s ${FAKE_SERIAL} logcat -c`,
    ]);
  }, cliSpawnTimeout(3));

  it("passes raw adb commands through, threading the serial when given", async () => {
    const { env, adbLog } = fakeAdbEnv();
    const targeted = await runCli(
      ["android", "adb", "--serial", FAKE_SERIAL, "--", "shell", "ls", "/sdcard"],
      env,
    );
    expect(targeted.code).toBe(0);

    const raw = await runCli(["android", "adb", "--", "devices"], env);
    expect(raw.code).toBe(0);

    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} shell ls /sdcard`,
      "devices",
    ]);
  }, cliSpawnTimeout(2));

  it("fails closed on ambiguous default android sessions instead of running raw adb", async () => {
    const { env, adbLog } = fakeAdbEnv();
    const projectDir = makeProjectDir();
    const sessionsDir = path.join(env.PICKFORGE_HOME, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    for (const [id, serial] of [
      ["andr-11111111", "emulator-5554"],
      ["andr-22222222", "emulator-5556"],
    ]) {
      fs.writeFileSync(
        path.join(sessionsDir, `${id}.json`),
        `${JSON.stringify({
          id,
          type: "android",
          createdAt: "2026-06-09T12:00:00.000Z",
          status: "running",
          projectDir,
          android: { avdName: "pickforge-avd", serial, consolePort: 5554 },
        })}\n`,
      );
    }
    const result = await runCli(
      [
        "android",
        "adb",
        "--json",
        "--project-dir",
        projectDir,
        "--",
        "devices",
      ],
      env,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.ok).toBe(false);
    expect(report.errors.join("\n")).toContain(
      "Multiple running android sessions",
    );
    expect(adbLogLines(adbLog)).toEqual([]);
  });

  it("fails closed when another project owns the only android session", async () => {
    const { env, adbLog } = fakeAdbEnv();
    const ownerProject = makeProjectDir("owner");
    const otherProject = makeProjectDir("other");
    const sessionsDir = path.join(env.PICKFORGE_HOME, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "andr-33333333.json"),
      `${JSON.stringify({
        id: "andr-33333333",
        type: "android",
        createdAt: "2026-06-09T12:00:00.000Z",
        status: "running",
        projectDir: ownerProject,
        android: { avdName: "pickforge-avd", serial: FAKE_SERIAL, consolePort: 5554 },
      })}\n`,
    );
    const result = await runCli(
      ["android", "adb", "--json", "--project-dir", otherProject, "--", "devices"],
      env,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.ok).toBe(false);
    expect(report.errors.join("\n")).toContain(
      "other projects have running android sessions",
    );
    expect(adbLogLines(adbLog)).toEqual([]);
  });

  it("fails actionably when no android session or serial is given", async () => {
    const { env } = fakeAdbEnv();
    const result = await runCli(["android", "tap", "1", "2", "--json"], env);
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.errors.join("\n")).toContain("No running android session");
  });
});
