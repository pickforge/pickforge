import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activePointerPath,
  listRuns,
  readActions,
  type EvidenceAction,
} from "@pickforge/lab-core";
import {
  adbLogLines,
  connectLab,
  FAKE_SERIAL,
  killFakeEmulator,
  makeFakeAndroidSdk,
  makeLabDirs,
  parseToolJson,
  PLANTED_TOKEN,
  PNG_MAGIC,
  removeLabDirs,
  writeAndroidSessionRecord,
  writeFakeAdbSdk,
  writeScript,
  type ConnectedLab,
  type LabDirs,
} from "./helpers.js";
import { holdTestPortLock } from "../../android/test/port-lock.js";

let dirs: LabDirs;
let lab: ConnectedLab;
let adbLog: string;
let sessionId: string;

beforeEach(async () => {
  dirs = makeLabDirs();
  adbLog = path.join(dirs.root, "adb.log");
  const sdk = writeFakeAdbSdk(dirs.root, adbLog);
  sessionId = writeAndroidSessionRecord(dirs.home, dirs.projectDir);
  lab = await connectLab({
    projectDir: dirs.projectDir,
    env: { PICKFORGE_HOME: dirs.home, PATH: dirs.binDir, ANDROID_HOME: sdk },
  });
});

afterEach(async () => {
  await lab.close();
  removeLabDirs(dirs);
});

function overwriteReadyAdb(opts: { logcat?: string } = {}): void {
  const logcatFile = path.join(dirs.root, "ready.logcat");
  fs.writeFileSync(logcatFile, `${opts.logcat ?? "I/App( 1): started"}\n`);
  writeScript(
    path.join(dirs.root, "adb-sdk", "platform-tools", "adb"),
    [
      'PATH="/usr/bin:/bin:$PATH"',
      `printf '%s\\n' "$*" >> "${adbLog}"`,
      'case "$*" in',
      '  *"+%s"*) echo 1000 ;;',
      `  *"logcat -d -v epoch"*) cat '${logcatFile}' ;;`,
      '  *"install -r"*) echo Success ;;',
      '  *resolve-activity*) echo "com.example.app/.MainActivity" ;;',
      '  *"dumpsys power"*) echo "  mWakefulness=Awake" ;;',
      '  *"am start"*) echo "Status: ok"; echo "LaunchState: COLD" ;;',
      "  *pidof*) echo 4242 ;;",
      "esac",
      "exit 0",
    ].join("\n"),
  );
}

describe("android tools (fake adb)", () => {
  it("threads the session serial through tap, type, back, and home", async () => {
    const tap = parseToolJson(
      await lab.client.callTool({
        name: "android_tap",
        arguments: { x: 10, y: 20 },
      }),
    );
    expect(tap.ok).toBe(true);
    expect(tap.serial).toBe(FAKE_SERIAL);
    expect(tap.sessionId).toBe(sessionId);

    await lab.client.callTool({
      name: "android_type",
      arguments: { text: "hi there" },
    });
    await lab.client.callTool({ name: "android_back", arguments: {} });
    await lab.client.callTool({ name: "android_home", arguments: {} });

    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} shell input tap 10 20`,
      `-s ${FAKE_SERIAL} shell input text hi%sthere`,
      `-s ${FAKE_SERIAL} shell input keyevent KEYCODE_BACK`,
      `-s ${FAKE_SERIAL} shell input keyevent KEYCODE_HOME`,
    ]);
  });

  it("records sanitized session actions without typed-value leakage", async () => {
    const typedSecret = `password-${PLANTED_TOKEN}`;
    await lab.client.callTool({
      name: "android_tap",
      arguments: { x: 10, y: 20 },
    });
    await lab.client.callTool({
      name: "android_type",
      arguments: { text: typedSecret },
    });
    await lab.client.callTool({ name: "android_back", arguments: {} });

    const [manifest] = await listRuns(dirs.projectDir);
    const records = await readActions(
      path.join(dirs.projectDir, ".picklab", "runs", manifest!.runId),
    );
    expect(records.map((record) => record.actionId)).toHaveLength(3);
    expect(
      records.map((record) => "tool" in record && record.tool),
    ).toEqual(["android_tap", "android_type", "android_back"]);
    expect(records[0]).toMatchObject({
      source: "mcp",
      sessionId,
      status: "ok",
      target: { x: 10, y: 20 },
    });
    expect(records[1]).toMatchObject({
      source: "mcp",
      sessionId,
      status: "ok",
      target: { length: typedSecret.length, inputType: "text" },
    });
    expect(JSON.stringify(records)).not.toContain(typedSecret);
    expect(JSON.stringify(records)).not.toContain(PLANTED_TOKEN);
    expect(
      fs.readdirSync(
        path.join(
          dirs.projectDir,
          ".picklab",
          "runs",
          manifest!.runId,
          "screenshots",
        ),
      ),
    ).toEqual([]);
  });

  it("swipes with argv arrays and records both endpoints in evidence", async () => {
    const report = parseToolJson(
      await lab.client.callTool({
        name: "android_swipe",
        arguments: { fromX: 160, fromY: 500, toX: 150, toY: 120, durationMs: 400 },
      }),
    );
    expect(report).toMatchObject({
      ok: true,
      serial: FAKE_SERIAL,
      sessionId,
      fromX: 160,
      fromY: 500,
      toX: 150,
      toY: 120,
      durationMs: 400,
    });
    await lab.client.callTool({
      name: "android_swipe",
      arguments: { fromX: 1, fromY: 2, toX: 3, toY: 4 },
    });
    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} shell input swipe 160 500 150 120 400`,
      `-s ${FAKE_SERIAL} shell input swipe 1 2 3 4`,
    ]);
    const [manifest] = await listRuns(dirs.projectDir);
    const records = await readActions(
      path.join(dirs.projectDir, ".picklab", "runs", manifest!.runId),
    );
    expect(records[0]).toMatchObject({
      source: "mcp",
      tool: "android_swipe",
      sessionId,
      status: "ok",
      target: { fromX: 160, fromY: 500, x: 150, y: 120 },
    });
    expect(records[1]).toMatchObject({
      target: { fromX: 1, fromY: 2, x: 3, y: 4 },
    });
  });

  it("installs an apk resolved against the project dir", async () => {
    const report = parseToolJson(
      await lab.client.callTool({
        name: "android_install_apk",
        arguments: { apkPath: "build/app.apk" },
      }),
    );
    expect(report.ok).toBe(true);
    const expected = path.join(dirs.projectDir, "build", "app.apk");
    expect(report.apkPath).toBe(expected);
    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} install -r ${expected}`,
    ]);
  });

  it("launches an app by package name", async () => {
    const report = parseToolJson(
      await lab.client.callTool({
        name: "android_launch_app",
        arguments: { packageName: "com.example.app" },
      }),
    );
    expect(report.ok).toBe(true);
    expect(report.component).toBe("com.example.app/.MainActivity");
    expect(report.pid).toBe(4242);
    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} shell cmd package resolve-activity --brief ` +
        "-a android.intent.action.MAIN -c android.intent.category.LAUNCHER com.example.app",
      `-s ${FAKE_SERIAL} shell dumpsys power`,
      `-s ${FAKE_SERIAL} shell am start -W -n com.example.app/.MainActivity`,
      `-s ${FAKE_SERIAL} shell pidof com.example.app`,
    ]);
  });

  it("waits for guest ready before install and launch when waitReadySeconds is set", async () => {
    overwriteReadyAdb();
    const apk = path.join(dirs.projectDir, "build", "app.apk");
    fs.mkdirSync(path.dirname(apk), { recursive: true });
    fs.writeFileSync(apk, "apk");
    const installed = parseToolJson(
      await lab.client.callTool({
        name: "android_install_apk",
        arguments: { apkPath: "build/app.apk", waitReadySeconds: 5 },
      }),
    );
    expect(installed.ok).toBe(true);
    expect(installed.guestReady).toMatchObject({
      kind: "guest-ready",
      serial: FAKE_SERIAL,
      lmkQuietS: null,
      quietNeedS: 30,
      boundMs: 5000,
    });
    const launched = parseToolJson(
      await lab.client.callTool({
        name: "android_launch_app",
        arguments: { packageName: "com.example.app", waitReadySeconds: 5 },
      }),
    );
    expect(launched.ok).toBe(true);
    expect(launched.guestReady.kind).toBe("guest-ready");
    const lines = adbLogLines(adbLog);
    expect(lines.filter((line) => line.includes("date +%s"))).toHaveLength(2);
    expect(
      lines.filter((line) => line.includes("logcat -d -v epoch")),
    ).toHaveLength(2);
    expect(lines.some((line) => line.includes("install -r"))).toBe(true);
    expect(lines.some((line) => line.includes("am start"))).toBe(true);
    const installAt = lines.findIndex((line) => line.includes("install -r"));
    const startAt = lines.findIndex((line) => line.includes("am start"));
    expect(installAt).toBeGreaterThan(1);
    expect(startAt).toBeGreaterThan(installAt);
  });

  it("fails closed with guest-not-ready and does not install or launch", async () => {
    overwriteReadyAdb({
      logcat: "999.0  1  1 I lowmemorykiller: Kill 'app' (9)",
    });
    const installed = await lab.client.callTool({
      name: "android_install_apk",
      arguments: { apkPath: "build/app.apk", waitReadySeconds: 1 },
    });
    expect(installed.isError).toBe(true);
    const installReport = parseToolJson(installed);
    expect(installReport.errors.join("\n")).toContain("[guest-not-ready]");
    expect(installReport.errors.join("\n")).toContain(
      "this action was not started",
    );
    const launched = await lab.client.callTool({
      name: "android_launch_app",
      arguments: { packageName: "com.example.app", waitReadySeconds: 1 },
    });
    expect(launched.isError).toBe(true);
    expect(parseToolJson(launched).errors.join("\n")).toContain(
      "[guest-not-ready]",
    );
    expect(adbLogLines(adbLog).join("\n")).not.toMatch(/install -r|am start/);
  });

  it("treats waitReadySeconds 0 as the default no-wait", async () => {
    overwriteReadyAdb();
    const launched = parseToolJson(
      await lab.client.callTool({
        name: "android_launch_app",
        arguments: { packageName: "com.example.app", waitReadySeconds: 0 },
      }),
    );
    expect(launched.ok).toBe(true);
    expect(launched.guestReady).toBeUndefined();
    expect(adbLogLines(adbLog).join("\n")).not.toMatch(/date \+%s|logcat/);
    expect(adbLogLines(adbLog).some((line) => line.includes("am start"))).toBe(
      true,
    );
  });

  it("honours MCP cancellation during wait-ready so launch never starts", async () => {
    overwriteReadyAdb({
      logcat: "999.0  1  1 I lowmemorykiller: Kill 'app' (9)",
    });
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = lab.client.callTool(
      {
        name: "android_launch_app",
        arguments: { packageName: "com.example.app", waitReadySeconds: 30 },
      },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 50);
    let result: unknown;
    try {
      result = await pending;
    } catch {
      result = undefined;
    }
    expect(Date.now() - startedAt).toBeLessThan(2000);
    if (result !== undefined) {
      expect(parseToolJson(result).errors.join("\n")).toMatch(/aborted/);
    }
    expect(adbLogLines(adbLog).join("\n")).not.toMatch(/install -r|am start/);
  });

  it("returns a compact ui tree with secrets redacted and density", async () => {
    const xml =
      '<?xml version="1.0"?><hierarchy rotation="0">' +
      '<node class="android.widget.FrameLayout" package="a.b" bounds="[0,0][100,200]">' +
      '<node class="android.widget.Button" text="Save" package="a.b" clickable="true" password="false" bounds="[10,20][90,60]" />' +
      `<node class="android.widget.TextView" text="token=${PLANTED_TOKEN}" package="a.b" bounds="[0,70][100,90]" />` +
      "</node></hierarchy>";
    const xmlFile = path.join(dirs.root, "ui.xml");
    fs.writeFileSync(xmlFile, xml);
    writeScript(
      path.join(dirs.root, "adb-sdk", "platform-tools", "adb"),
      [
        'PATH="/usr/bin:/bin:$PATH"',
        `printf '%s\\n' "$*" >> "${adbLog}"`,
        'case "$*" in',
        '  *"uiautomator dump"*) echo dumped ;;',
        `  *"cat /sdcard/pickforge-lab-ui.xml"*) cat '${xmlFile}' ;;`,
        '  *"wm density"*) echo "Physical density: 440"; echo "Override density: 420" ;;',
        "esac",
        "exit 0",
      ].join("\n"),
    );
    const result = await lab.client.callTool({
      name: "android_get_ui_tree",
      arguments: {},
    });
    const report = parseToolJson(result);
    expect(report).toMatchObject({
      ok: true,
      format: "compact",
      density: 420,
      nodes: 2,
      totalNodes: 3,
      truncated: false,
      empty: false,
    });
    expect(report.xml).toBeUndefined();
    const content = (result as { content: Array<{ type: string; text: string }> })
      .content;
    expect(content[1]).toEqual({
      type: "text",
      text:
        'Button "Save" pkg=a.b [10,20][90,60] clickable\n' +
        'TextView "token=[REDACTED]" pkg=a.b [0,70][100,90]',
    });
    expect(JSON.stringify(result)).not.toContain(PLANTED_TOKEN);
    expect(report.accessibility).toMatchObject({
      heuristic: true,
      density: 420,
      clickableNodes: 1,
      counts: { smallTouchTarget: 1, unlabeledClickable: 0, unmeasuredBounds: 0 },
      unknown: { clipping: "unknown", overlap: "unknown", contrast: "unknown" },
    });
    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} shell uiautomator dump /sdcard/pickforge-lab-ui.xml`,
      `-s ${FAKE_SERIAL} exec-out cat /sdcard/pickforge-lab-ui.xml`,
      `-s ${FAKE_SERIAL} shell rm -f /sdcard/pickforge-lab-ui.xml`,
      `-s ${FAKE_SERIAL} shell wm density`,
    ]);

    const withoutA11y = parseToolJson(
      await lab.client.callTool({
        name: "android_get_ui_tree",
        arguments: { accessibility: false },
      }),
    );
    expect(withoutA11y.ok).toBe(true);
    expect(withoutA11y.accessibility).toBeUndefined();
  });

  it("reports unknown touch-target status when screen density is unavailable", async () => {
    const result = await lab.client.callTool({
      name: "android_get_ui_tree",
      arguments: {},
    });
    const report = parseToolJson(result);
    expect(report.ok).toBe(true);
    expect(report.density).toBeNull();
    expect(report.accessibility).toMatchObject({
      heuristic: true,
      density: null,
      unknown: { clipping: "unknown", overlap: "unknown", contrast: "unknown" },
    });
    const checks = report.accessibility.checks as Array<{
      name: string;
      status: string;
    }>;
    expect(
      checks.find((c) => c.name === "heuristic:android-small-touch-target")?.status,
    ).toBe("unknown");
    expect(JSON.stringify(report.accessibility)).not.toContain(PLANTED_TOKEN);
  });

  it("applies maxChars across both the compact tree and accessibility findings", async () => {
    const buttons = Array.from(
      { length: 30 },
      (_, i) =>
        `<node class="android.widget.ImageButton" resource-id="a.b:id/btn_${i}" ` +
        `package="a.b" clickable="true" bounds="[0,${i * 20}][20,${i * 20 + 20}]" />`,
    ).join("");
    const xmlFile = path.join(dirs.root, "many-findings.xml");
    fs.writeFileSync(
      xmlFile,
      `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${buttons}</hierarchy>`,
    );
    writeScript(
      path.join(dirs.root, "adb-sdk", "platform-tools", "adb"),
      [
        'PATH="/usr/bin:/bin:$PATH"',
        `printf '%s\\n' "$*" >> "${adbLog}"`,
        'case "$*" in',
        '  *"uiautomator dump"*) echo dumped ;;',
        `  *"cat /sdcard/pickforge-lab-ui.xml"*) cat '${xmlFile}' ;;`,
        '  *"wm density"*) echo "Physical density: 160" ;;',
        "esac",
        "exit 0",
      ].join("\n"),
    );

    const mid = await lab.client.callTool({
      name: "android_get_ui_tree",
      arguments: { maxChars: 2_500 },
    });
    const midReport = parseToolJson(mid);
    const midTree = (mid as { content: Array<{ text: string }> }).content[1]!.text;
    const midA11yChars = JSON.stringify(
      { accessibility: midReport.accessibility },
      null,
      2,
    ).length;
    expect(midReport.ok).toBe(true);
    expect(midReport.truncated).toBe(true);
    expect(midReport.accessibility.totalFindings).toBe(60);
    expect(midReport.accessibility.truncatedFindings).toBe(true);
    expect(midReport.accessibility.notice).toContain("Raise maxChars");
    expect(midA11yChars + midTree.length).toBeLessThanOrEqual(2_500);

    const tiny = await lab.client.callTool({
      name: "android_get_ui_tree",
      arguments: { maxChars: 1_000 },
    });
    const tinyReport = parseToolJson(tiny);
    const tinyTree = (tiny as { content: Array<{ text: string }> }).content[1]!.text;
    const tinyA11yChars = JSON.stringify(
      { accessibility: tinyReport.accessibility },
      null,
      2,
    ).length;
    expect(tinyReport.ok).toBe(true);
    expect(tinyReport.truncated).toBe(true);
    expect(tinyReport.accessibility.findings).toEqual([]);
    expect(tinyReport.accessibility.truncatedFindings).toBe(true);
    expect(tinyReport.accessibility.truncatedChecks).toBe(true);
    expect(tinyReport.accessibility.notice).toContain("0 of 60");
    expect(tinyA11yChars + tinyTree.length).toBeLessThanOrEqual(1_000);

    // Raising maxChars returns all 60 findings without a hidden 50-finding cap.
    const large = await lab.client.callTool({
      name: "android_get_ui_tree",
      arguments: { maxChars: 40_000 },
    });
    const largeReport = parseToolJson(large);
    const largeTree = (large as { content: Array<{ text: string }> }).content[1]!.text;
    const largeA11yChars = JSON.stringify(
      { accessibility: largeReport.accessibility },
      null,
      2,
    ).length;
    expect(largeReport.ok).toBe(true);
    expect(largeReport.truncated).toBe(false);
    expect(largeReport.accessibility.findings).toHaveLength(60);
    expect(largeReport.accessibility.truncatedFindings).toBe(false);
    expect(largeA11yChars + largeTree.length).toBeLessThanOrEqual(40_000);
  });

  it("returns raw ui tree xml on request, redacted and size limited", async () => {
    const report = parseToolJson(
      await lab.client.callTool({
        name: "android_get_ui_tree",
        arguments: { raw: true },
      }),
    );
    expect(report.ok).toBe(true);
    expect(report.format).toBe("raw");
    expect(report.density).toBeNull();
    expect(report.truncated).toBe(false);
    expect(report.xml).toContain("<hierarchy");
    expect(report.xml).toContain("[REDACTED]");
    expect(report.xml).not.toContain(PLANTED_TOKEN);
    expect(report.totalChars).toBe(report.xml.length);
  });

  it("rejects a tiny maxChars before any adb call", async () => {
    const tiny = await lab.client.callTool({
      name: "android_get_ui_tree",
      arguments: { maxChars: 10 },
    });
    expect((tiny as { isError?: boolean }).isError).toBe(true);
    expect(adbLogLines(adbLog)).toEqual([]);
    const result = await lab.client.callTool({
      name: "android_get_ui_tree",
      arguments: { maxChars: 1000 },
    });
    const report = parseToolJson(result);
    expect(report).toMatchObject({ ok: true, empty: false, nodes: 1 });
    const text = (result as { content: Array<{ text: string }> }).content[1]!.text;
    expect(text).toBe('node "token=[REDACTED]"');
  });

  it("redacts secrets from android_logcat output", async () => {
    const report = parseToolJson(
      await lab.client.callTool({
        name: "android_logcat",
        arguments: { lines: 5 },
      }),
    );
    expect(report.ok).toBe(true);
    expect(report.output).toContain("[REDACTED]");
    expect(report.output).not.toContain(PLANTED_TOKEN);
  });

  it("saves redacted UI tree and logcat artifacts directly into evidence and records unavailable on error (#388)", async () => {
    const compactReport = parseToolJson(
      await lab.client.callTool({
        name: "android_get_ui_tree",
        arguments: {},
      }),
    );
    expect(compactReport.evidenceArtifact).toMatchObject({
      origin: "android-ui-tree",
      kind: "tree",
      status: "captured",
      format: "text",
    });
    const compactStored = fs.readFileSync(compactReport.evidenceArtifact.path, "utf8");
    expect(compactStored).toContain("[REDACTED]");
    expect(compactStored).not.toContain(PLANTED_TOKEN);

    const rawReport = parseToolJson(
      await lab.client.callTool({
        name: "android_get_ui_tree",
        arguments: { raw: true },
      }),
    );
    expect(rawReport.evidenceArtifact).toMatchObject({
      origin: "android-ui-tree",
      kind: "tree",
      status: "captured",
      format: "xml",
    });
    const rawStored = fs.readFileSync(rawReport.evidenceArtifact.path, "utf8");
    expect(rawStored).toContain("<hierarchy");
    expect(rawStored).not.toContain(PLANTED_TOKEN);

    const logReport = parseToolJson(
      await lab.client.callTool({
        name: "android_logcat",
        arguments: { lines: 5 },
      }),
    );
    expect(logReport.evidenceArtifact).toMatchObject({
      origin: "android-logcat",
      kind: "log",
      status: "captured",
      format: "text",
    });
    const logStored = fs.readFileSync(logReport.evidenceArtifact.path, "utf8");
    expect(logStored).toContain("[REDACTED]");
    expect(logStored).not.toContain(PLANTED_TOKEN);

    const [manifestBeforeFailure] = await listRuns(dirs.projectDir);
    expect(manifestBeforeFailure).toBeDefined();
    const runDir = path.join(
      dirs.projectDir,
      ".picklab",
      "runs",
      manifestBeforeFailure!.runId,
    );
    await fs.promises.rm(path.join(runDir, "logs"), { recursive: true, force: true });
    const unavailTree = parseToolJson(
      await lab.client.callTool({
        name: "android_get_ui_tree",
        arguments: {},
      }),
    );
    expect(unavailTree.ok).toBe(true);
    expect(unavailTree.evidenceArtifact).toMatchObject({
      origin: "android-ui-tree",
      kind: "tree",
      status: "unavailable",
    });

    writeScript(
      path.join(dirs.root, "adb-sdk", "platform-tools", "adb"),
      [
        'PATH="/usr/bin:/bin:$PATH"',
        `echo "logcat failed token=${PLANTED_TOKEN}" >&2`,
        "exit 1",
      ].join("\n"),
    );
    const failedLog = await lab.client.callTool({
      name: "android_logcat",
      arguments: { lines: 5 },
    });
    expect((failedLog as { isError?: boolean }).isError).toBe(true);

    const records = (await readActions(runDir)).filter(
      (entry): entry is EvidenceAction => "tool" in entry,
    );
    expect(records.map((r) => r.textArtifacts?.[0])).toMatchObject([
      { origin: "android-ui-tree", kind: "tree", status: "captured", format: "text" },
      { origin: "android-ui-tree", kind: "tree", status: "captured", format: "xml" },
      { origin: "android-logcat", kind: "log", status: "captured", format: "text" },
      { origin: "android-ui-tree", kind: "tree", status: "unavailable" },
      { origin: "android-logcat", kind: "log", status: "unavailable" },
    ]);
    expect(JSON.stringify(records)).not.toContain(PLANTED_TOKEN);
  });

  it("redacts secrets from android_run_adb output", async () => {
    const report = parseToolJson(
      await lab.client.callTool({
        name: "android_run_adb",
        arguments: { args: ["logcat", "-d", "-t", "5"] },
      }),
    );
    expect(report.ok).toBe(true);
    expect(report.stdout).toContain("[REDACTED]");
    expect(report.stdout).not.toContain(PLANTED_TOKEN);
    expect(adbLogLines(adbLog)).toEqual([
      `-s ${FAKE_SERIAL} logcat -d -t 5`,
    ]);
  });

  it("captures a screenshot into a run with inline image content", async () => {
    const result = await lab.client.callTool({
      name: "android_screenshot",
      arguments: {},
    });
    const report = parseToolJson(result);
    expect(report.ok).toBe(true);
    expect(report.serial).toBe(FAKE_SERIAL);
    expect(report.runId).toBeDefined();
    const file = fs.readFileSync(report.path as string);
    expect(file.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)).toBe(true);
    const content = result.content as Array<Record<string, any>>;
    const image = content.find((block) => block.type === "image");
    expect(image).toBeDefined();
    expect(image?.mimeType).toBe("image/png");
    expect(
      Buffer.from(image?.data as string, "base64")
        .subarray(0, PNG_MAGIC.length)
        .equals(PNG_MAGIC),
    ).toBe(true);
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(
          dirs.projectDir,
          ".picklab",
          "runs",
          report.runId as string,
          "manifest.json",
        ),
        "utf8",
      ),
    );
    expect(manifest.sessionId).toBe(sessionId);
    expect(manifest.evidenceVersion).toBe(1);
    expect(manifest.artifacts).toEqual([]);
    const records = await readActions(
      path.join(
        dirs.projectDir,
        ".picklab",
        "runs",
        report.runId as string,
      ),
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      source: "mcp",
      tool: "android_screenshot",
      sessionId,
      status: "ok",
    });
    expect(
      "artifacts" in records[0]! ? records[0].artifacts : undefined,
    ).toEqual([
      path.join("screenshots", path.basename(report.path as string)),
    ]);
  });

  it("uses an explicit serial without a session", async () => {
    const report = parseToolJson(
      await lab.client.callTool({
        name: "android_tap",
        arguments: { serial: "emulator-5556", x: 1, y: 2 },
      }),
    );
    expect(report.ok).toBe(true);
    expect(report.serial).toBe("emulator-5556");
    expect(report.sessionId).toBeUndefined();
    expect(adbLogLines(adbLog)).toEqual([
      "-s emulator-5556 shell input tap 1 2",
    ]);
  });

  it("rejects passing both session and serial", async () => {
    const result = await lab.client.callTool({
      name: "android_tap",
      arguments: { session: sessionId, serial: "emulator-5556", x: 1, y: 2 },
    });
    expect(result.isError).toBe(true);
  });

  it("surfaces session ambiguity instead of running serial-less adb", async () => {
    writeAndroidSessionRecord(dirs.home, dirs.projectDir, "emulator-5558");
    const result = await lab.client.callTool({
      name: "android_run_adb",
      arguments: { args: ["devices"] },
    });
    expect(result.isError).toBe(true);
    const report = parseToolJson(result);
    expect(report.errors[0]).toContain("Multiple running android sessions");
    expect(adbLogLines(adbLog)).toEqual([]);
  });
});

describe("android_start backend config", () => {
  it("passes config android.backend to backend selection", async () => {
    const configDirs = makeLabDirs();
    fs.mkdirSync(path.join(configDirs.projectDir, ".picklab"), { recursive: true });
    fs.writeFileSync(
      path.join(configDirs.projectDir, ".picklab", "config.json"),
      JSON.stringify({ android: { backend: "genymotion" } }),
    );
    // No gmtool on PATH: `auto` would fall back to the AVD, so only the
    // configured `genymotion` backend fails this way.
    const configLab = await connectLab({
      projectDir: configDirs.projectDir,
      env: { PICKFORGE_HOME: configDirs.home, PATH: configDirs.binDir },
    });
    try {
      const result = await configLab.client.callTool({ name: "android_start", arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(parseToolJson(result))).toMatch(
        /Genymotion backend requested but gmtool not found/,
      );
    } finally {
      await configLab.close();
      removeLabDirs(configDirs);
    }
  });
});

describe("android_start (fake sdk)", () => {
  // android_start without a port probes from the 5556 floor, like the CLI
  // lifecycle tests, so share their host-wide lock (#308).
  holdTestPortLock("auto-floor");

  it("starts and destroys an emulator session", async () => {
    const startDirs = makeLabDirs();
    const { sdk, pidFile, avdHome } = makeFakeAndroidSdk(startDirs.root, {
      bootAfterPolls: 2,
    });
    const startLab = await connectLab({
      projectDir: startDirs.projectDir,
      env: {
        PICKFORGE_HOME: startDirs.home,
        PATH: startDirs.binDir,
        ANDROID_HOME: sdk,
        ANDROID_AVD_HOME: avdHome,
      },
    });
    const progress: Array<{ progress: number; message?: string }> = [];
    try {
      const started = parseToolJson(
        await startLab.client.callTool(
          {
            name: "android_start",
            arguments: {},
          },
          {
            timeout: 9_000,
            resetTimeoutOnProgress: true,
            onprogress: (notification) => {
              progress.push(notification);
            },
          },
        ),
      );
      expect(started.ok).toBe(true);
      expect(progress.length).toBeGreaterThanOrEqual(1);
      expect(
        progress.some((entry) => /boot|emulator/i.test(entry.message ?? "")),
      ).toBe(true);
      const session = started.sessions[0];
      expect(session.id).toMatch(/^andr-[0-9a-f]+$/);
      expect(session.avdName).toBe("pickforge-avd");
      expect(session.serial).toMatch(/^emulator-\d+$/);

      const [activeManifest] = await listRuns(startDirs.projectDir);
      expect(activeManifest).toMatchObject({
        sessionId: session.id,
        status: "running",
        evidenceVersion: 1,
      });
      expect(
        await readActions(
          path.join(
            startDirs.projectDir,
            ".picklab",
            "runs",
            activeManifest!.runId,
          ),
        ),
      ).toMatchObject([
        {
          source: "mcp",
          tool: "android_start",
          sessionId: session.id,
          status: "ok",
        },
      ]);

      const destroyed = parseToolJson(
        await startLab.client.callTool({
          name: "session_destroy",
          arguments: { sessionId: session.id },
        }),
      );
      expect(destroyed.ok).toBe(true);
      expect(destroyed.destroyed).toEqual([session.id]);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(() => process.kill(pid, 0)).toThrow();
      const [finalizedManifest] = await listRuns(startDirs.projectDir);
      expect(finalizedManifest).toMatchObject({
        runId: activeManifest!.runId,
        status: "completed",
      });
      expect(
        await readActions(
          path.join(
            startDirs.projectDir,
            ".picklab",
            "runs",
            finalizedManifest!.runId,
          ),
        ),
      ).toMatchObject([
        { tool: "android_start", status: "ok" },
        { tool: "session_destroy", status: "ok" },
      ]);
      expect(
        await fs.promises.readFile(
          path.join(
            startDirs.projectDir,
            ".picklab",
            "runs",
            finalizedManifest!.runId,
            "report.html",
          ),
          "utf8",
        ),
      ).toContain("session_destroy");
      expect(
        fs.existsSync(await activePointerPath(startDirs.projectDir, session.id)),
      ).toBe(false);
    } finally {
      killFakeEmulator(pidFile);
      await startLab.close();
      removeLabDirs(startDirs);
    }
  }, 60_000);

  it("drives fold, posture, Resizable preset, error handling, and reset via android_device_state (#355)", async () => {
    const devDirs = makeLabDirs();
    const sdk = path.join(devDirs.root, "fake-sdk");
    const platformTools = path.join(sdk, "platform-tools");
    fs.mkdirSync(platformTools, { recursive: true });
    const statePath = path.join(sdk, "state.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        profile: "foldable",
        width: 2208,
        height: 1840,
        density: 420,
        rotation: 0,
        deviceState: "OPENED",
        draft: "checkout-note",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(platformTools, "adb"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => {
  const tmp = statePath + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
  fs.renameSync(tmp, statePath);
};
const args = process.argv.slice(2);
const cmd = args[0] === "-s" ? args.slice(2) : args;
if (cmd[0] === "emu") {
  if (cmd[1] === "fold") {
    if (state.profile !== "foldable") { console.log("KO: Failed to set posture"); process.exit(0); }
    state.width = 1080; state.height = 2092; state.deviceState = "CLOSED"; save(); console.log("OK"); process.exit(0);
  }
  if (cmd[1] === "unfold") {
    if (state.profile !== "foldable") { console.log("KO: Failed to set posture"); process.exit(0); }
    state.width = 2208; state.height = 1840; state.deviceState = "OPENED"; save(); console.log("OK"); process.exit(0);
  }
  if (cmd[1] === "posture") {
    if (state.profile !== "foldable") { console.log("KO: Failed to set posture"); process.exit(0); }
    const names = { "1": "CLOSED", "2": "HALF_OPENED", "3": "OPENED", "4": "FLIPPED", "5": "TENT" };
    state.deviceState = names[cmd[2]] || "OPENED";
    state.width = state.deviceState === "CLOSED" ? 1080 : 2208;
    state.height = state.deviceState === "CLOSED" ? 2092 : 1840;
    save(); console.log("OK"); process.exit(0);
  }
  if (cmd[1] === "resize-display") {
    if (state.profile !== "resizable") { console.log("KO: Failed to resize display"); process.exit(0); }
    const presets = { "0": [1080, 2400, 420], "1": [2208, 1840, 420], "2": [1920, 1200, 320], "3": [1920, 1080, 320] };
    [state.width, state.height, state.density] = presets[cmd[2]];
    save(); console.log("OK"); process.exit(0);
  }
  if (cmd[1] === "rotate") {
    state.rotation = [0, 90, 180, 270][([0, 90, 180, 270].indexOf(state.rotation) + 1) % 4];
    save(); console.log("OK"); process.exit(0);
  }
}
if (cmd[0] === "exec-out" && cmd[1] === "cat") {
  const pane = state.width >= 1800 ? "two-pane" : "single-pane";
  console.log('<hierarchy><node class="android.widget.TextView" text="' + pane + '" bounds="[0,0][200,100]"/><node class="android.widget.EditText" text="' + state.draft + '" bounds="[0,120][400,220]"/></hierarchy>');
  process.exit(0);
}
if (cmd[0] === "shell") {
  const joined = cmd.slice(1).join(" ");
  if (joined === "wm size") { console.log("Physical size: " + state.width + "x" + state.height); process.exit(0); }
  if (joined === "wm density") { console.log("Physical density: " + state.density); process.exit(0); }
  if (joined === "dumpsys window displays") { console.log("mCurrentRotation=ROTATION_" + state.rotation); process.exit(0); }
  if (joined === "cmd device_state state") {
    if (state.deviceState === null) process.exit(1);
    console.log("Committed state: 3:" + state.deviceState);
    process.exit(0);
  }
  if (joined.startsWith("uiautomator dump")) { process.exit(0); }
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const devSessionId = writeAndroidSessionRecord(
      devDirs.home,
      devDirs.projectDir,
    );
    const devLab = await connectLab({
      projectDir: devDirs.projectDir,
      env: {
        ...process.env,
        HOME: devDirs.home,
        PICKFORGE_HOME: devDirs.home,
        ANDROID_HOME: sdk,
        ANDROID_SDK_ROOT: sdk,
        PATH: `${platformTools}:${process.env.PATH ?? ""}`,
      },
    });
    try {
      const folded = parseToolJson(
        await devLab.client.callTool({
          name: "android_device_state",
          arguments: { session: devSessionId, fold: "folded" },
        }),
      );
      expect(folded.ok).toBe(true);
      expect(folded.state).toMatchObject({ width: 1080, height: 2092, deviceState: "CLOSED" });

      // UI tree reflects single-pane folded layout while preserving form draft.
      const foldedTreeRes = await devLab.client.callTool({
        name: "android_get_ui_tree",
        arguments: { session: devSessionId },
      });
      const foldedTree = (foldedTreeRes as { content: Array<{ text: string }> }).content[1]!.text;
      expect(foldedTree).toContain("single-pane");
      expect(foldedTree).toContain("checkout-note");

      // Unsupported displayPreset on foldable fails explicitly as isError.
      const unsupported = await devLab.client.callTool({
        name: "android_device_state",
        arguments: { session: devSessionId, displayPreset: "tablet" },
      });
      expect((unsupported as { isError?: boolean }).isError).toBe(true);
      expect(parseToolJson(unsupported).errors[0]).toMatch(
        /Unsupported Android device control "displayPreset"/i,
      );

      // Reset returns to recorded OPENED state without losing form draft.
      const resetRes = parseToolJson(
        await devLab.client.callTool({
          name: "android_device_state",
          arguments: { session: devSessionId, reset: true },
        }),
      );
      expect(resetRes.ok).toBe(true);
      expect(resetRes.reset).toBe(true);
      expect(resetRes.state).toMatchObject({ width: 2208, height: 1840, deviceState: "OPENED" });

      // Switch fake device to Resizable AVD and test displayPreset + reset.
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          profile: "resizable",
          width: 1080,
          height: 2400,
          density: 420,
          rotation: 0,
          deviceState: null,
          draft: "checkout-note",
        }),
        "utf8",
      );
      const tablet = parseToolJson(
        await devLab.client.callTool({
          name: "android_device_state",
          arguments: { session: devSessionId, displayPreset: "tablet" },
        }),
      );
      expect(tablet.ok).toBe(true);
      expect(tablet.state).toMatchObject({
        width: 1920,
        height: 1200,
        density: 320,
        displayPreset: "tablet",
      });
      const resetTablet = parseToolJson(
        await devLab.client.callTool({
          name: "android_device_state",
          arguments: { session: devSessionId, reset: true },
        }),
      );
      expect(resetTablet.state).toMatchObject({
        width: 1080,
        height: 2400,
        displayPreset: "phone",
      });
    } finally {
      await devLab.close();
      removeLabDirs(devDirs);
    }
  }, 30_000);
});
