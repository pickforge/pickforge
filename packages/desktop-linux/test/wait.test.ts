import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { listWindows } from "../src/apps.js";
import { startXvfb, stopXvfb } from "../src/display.js";
import { pngPixelDigest } from "../src/png.js";
import { screenshot } from "../src/screenshot.js";
import { findOnPath } from "../src/util.js";
import { acquireHumanLease, checkHumanLeaseBusy, createSession, HumanControlActiveError, ObservationTimeoutError } from "@pickforge/lab-core";
import { desktopWait } from "../src/wait.js";
import { captureX11RgbDigest, parseSetupScreen } from "../src/x11-capture.js";
import { encodePng } from "./png-fixture.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-wait-"));
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
});

function rgb(r: number, g: number, b: number): Buffer {
  return Buffer.from([r, g, b]);
}

function writeBin(name: string, body: string): string {
  const file = path.join(tmp, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path.dirname(file);
}

function writeCapture(body: string): string {
  const bin = writeBin("bin/import", body);
  writeBin("bin/maim", body);
  writeBin("bin/scrot", body);
  return bin;
}

function toolEnv(bin: string): NodeJS.ProcessEnv {
  return { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` };
}

it("treats a hung capture as timeout instead of a subprocess error", async () => {
  const baseline = path.join(tmp, "base.png");
  fs.writeFileSync(baseline, encodePng(1, 1, rgb(3, 3, 3)));
  const bin = writeCapture(
    `for a in "$@"; do out="$a"; done\n/bin/sleep 30\n/bin/cp "${baseline}" "$out"`,
  );
  const started = Date.now();
  const result = await desktopWait({
    display: ":219",
    mode: { type: "changed", baselinePath: baseline },
    timeoutMs: 200,
    env: toolEnv(bin),
  });
  expect(result.reason).toBe("timeout");
  expect(Date.now() - started).toBeLessThan(8_000);
});

it("times out when comparison itself overruns the remaining budget", async () => {
  const baseline = path.join(tmp, "base.png");
  const called = path.join(tmp, "converter-called");
  // Include a tRNS chunk so pngPixelDigest takes the ImageMagick fallback path
  // and exercises subprocess timeout handling.
  fs.writeFileSync(
    baseline,
    encodePng(1, 1, rgb(4, 4, 4), [{ type: "tRNS", data: Buffer.alloc(6) }]),
  );
  const binDir = writeCapture(
    `for a in "$@"; do out="$a"; done\n/bin/cp "${baseline}" "$out"`,
  );
  writeBin(
    "bin/convert",
    `: > "${called}"\n/bin/sleep 20\nexit 1`,
  );
  writeBin(
    "bin/magick",
    `: > "${called}"\n/bin/sleep 20\nexit 1`,
  );
  const result = await desktopWait({
    display: ":219",
    mode: { type: "changed", baselinePath: baseline },
    timeoutMs: 250,
    env: { PATH: binDir },
  });
  expect(result.reason).toBe("timeout");
  expect(fs.existsSync(called)).toBe(true);
});

it("redacts secrets in the returned window name", async () => {
  const token = `ghp_${"a".repeat(36)}`;
  const bin = writeBin(
    "bin/xdotool",
    `case "$1" in\n  search) echo 7 ;;\n  getwindowname) echo "secret ${token}" ;;\nesac`,
  );
  const result = await desktopWait({
    display: ":219",
    mode: { type: "window", name: "secret" },
    timeoutMs: 1_000,
    env: toolEnv(bin),
  });
  expect(result.reason).toBe("window");
  expect(result.window?.name).not.toContain(token);
  expect(JSON.stringify(result)).not.toContain(token);
});

it("times out slow title queries instead of throwing a subprocess error", async () => {
  const bin = writeBin(
    "bin/xdotool",
    'case "$1" in\n  search) printf "1\\n2\\n3\\n4\\n5\\n" ;;\n  getwindowname) /bin/sleep 0.4; echo Slow ;;\nesac',
  );
  const result = await desktopWait({
    display: ":219",
    mode: { type: "window", name: "Never" },
    timeoutMs: 300,
    env: toolEnv(bin),
  });
  expect(result.reason).toBe("timeout");
});

it("surfaces permanent query failures, even if their text contains timed out", async () => {
  const bin = writeBin("bin/xdotool", 'echo "Failed creating new xdo instance: timed out configuration" >&2; exit 1');
  await expect(desktopWait({ display: ":219", mode: { type: "window", name: "Any" }, timeoutMs: 1000, env: toolEnv(bin) })).rejects.toThrow(/Failed creating/);
  await expect(desktopWait({ display: ":219", mode: { type: "window", name: "Any" }, timeoutMs: 1000, env: { PATH: path.join(tmp, "missing") } })).rejects.toThrow(/not found/);
});

it("surfaces permanent title-query errors but tolerates a disappeared window", async () => {
  const bin = writeBin("bin/xdotool", 'case "$1" in\n search) echo 1 ;;\n getwindowname) echo "Failed creating new xdo instance." >&2; exit 1 ;;\nesac');
  await expect(desktopWait({ display: ":219", mode: { type: "window", name: "Any" }, timeoutMs: 1000, env: toolEnv(bin) })).rejects.toThrow(/title query failed/);
  writeBin("bin/xdotool", 'case "$1" in\n search) echo 1 ;;\n getwindowname) echo "X Error: BadWindow (invalid Window parameter)" >&2; exit 1 ;;\nesac');
  const result = await desktopWait({ display: ":219", mode: { type: "window", name: "Any" }, timeoutMs: 200, env: toolEnv(bin) });
  expect(result.reason).toBe("timeout");
});

it("keeps legacy inventories complete while explicit bounds fail rather than truncate", async () => {
  const bin = writeBin("bin/xdotool", 'case "$1" in\n search) printf "1\\n2\\n3\\n" ;;\n getwindowname) /bin/sleep 0.08; echo Duplicate ;;\nesac');
  expect(await listWindows(":219", toolEnv(bin))).toHaveLength(3);
  await expect(listWindows(":219", toolEnv(bin), 120)).rejects.toBeInstanceOf(ObservationTimeoutError);
});


it.each(["changed", "stable", "window"] as const)("stops a running %s wait when a human acquires the lease", async (type) => {
  const baseline = path.join(tmp, "baseline.png");
  fs.writeFileSync(baseline, encodePng(1, 1, rgb(2, 3, 4)));
  const bin = writeCapture(`for a in "$@"; do out="$a"; done\n/bin/cp "${baseline}" "$out"`);
  writeBin("bin/xdotool", "exit 1");
  const env = { ...toolEnv(bin), PICKFORGE_HOME: path.join(tmp, "home") };
  const { id } = await createSession({ type: "desktop", status: "running", projectDir: tmp }, env);
  let checks = 0;
  const busyCheck = async () => {
    checks++;
    if (checks === 3) await acquireHumanLease(id, env, { drainTimeoutMs: 50 });
    const lease = await checkHumanLeaseBusy(id, env);
    if (lease !== undefined) throw new HumanControlActiveError(lease);
  };
  const mode = type === "changed" ? { type, baselinePath: baseline } :
    type === "stable" ? { type, stableMs: 60_000 } : { type, name: "Absent" };
  await expect(desktopWait({ display: ":219", mode, timeoutMs: 5_000, env, busyCheck })).rejects.toThrow(HumanControlActiveError);
  expect(checks).toBe(3);
});

it.each([
  ["a capture that ignores SIGTERM and leaves a detached child on its output",
    (pidFile: string) => `trap '' TERM\nsetsid /bin/sh -c 'echo $$ > "${pidFile}"; exec /bin/sleep 30' &\n/bin/sleep 30`],
])("stops %s when a takeover starts, so the lease drains", async (_name, stall) => {
  const baseline = path.join(tmp, "base.png");
  const pidFile = path.join(tmp, "detached.pid");
  fs.writeFileSync(baseline, encodePng(1, 1, rgb(3, 3, 3)));
  const bin = writeCapture(`for a in "$@"; do out="$a"; done\n${stall(pidFile)}\n/bin/cp "${baseline}" "$out"`);
  const env = { ...toolEnv(bin), PICKFORGE_HOME: path.join(tmp, "home") };
  const { id } = await createSession({ type: "desktop", status: "running", projectDir: tmp }, env);
  try {
    const waiting = desktopWait({ display: ":219", mode: { type: "changed", baselinePath: baseline }, timeoutMs: 60_000, env, sessionId: id });
    const outcome = waiting.then(() => "resolved", (error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    await acquireHumanLease(id, env);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await outcome).toBeInstanceOf(HumanControlActiveError);
  } finally {
    if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
  }
}, 20_000);

it("keeps a slow capture that ends within the wait", async () => {
  const baseline = path.join(tmp, "base.png");
  const changed = path.join(tmp, "changed.png");
  fs.writeFileSync(baseline, encodePng(1, 1, rgb(3, 3, 3)));
  fs.writeFileSync(changed, encodePng(1, 1, rgb(9, 9, 9)));
  const bin = writeCapture(`for a in "$@"; do out="$a"; done\n/bin/sleep 3.5\n/bin/cp "${changed}" "$out"`);
  const env = { ...toolEnv(bin), PICKFORGE_HOME: path.join(tmp, "home") };
  const { id } = await createSession({ type: "desktop", status: "running", projectDir: tmp }, env);
  const result = await desktopWait({ display: ":219", mode: { type: "changed", baselinePath: baseline }, timeoutMs: 10_000, env, sessionId: id });
  expect(result).toMatchObject({ reason: "changed", samples: 1 });
}, 20_000);

it.skipIf(findOnPath("Xvfb") === null)("digests a live Xvfb framebuffer directly over X11 without screenshot or ImageMagick tools", async () => {
  const logDir = path.join(tmp, "xvfb-logs");
  fs.mkdirSync(logDir, { recursive: true });
  const disp = await startXvfb({ width: 320, height: 240, logDir });
  try {
    const x11Digest = await captureX11RgbDigest(disp.display, { timeoutMs: 5_000 });
    expect(x11Digest).toMatch(/^[0-9a-f]{64}$/);
    const stable = await desktopWait({
      display: disp.display,
      mode: { type: "stable", stableMs: 150 },
      timeoutMs: 5_000,
      env: { PATH: "" },
    });
    expect(stable.reason).toBe("stable");
    expect(stable.samples).toBeGreaterThanOrEqual(2);
    if (findOnPath("import") !== null) {
      const shotPath = path.join(tmp, "live-shot.png");
      await screenshot({ display: disp.display, outPath: shotPath, tool: "import", countWindows: false });
      expect(await pngPixelDigest(shotPath)).toBe(x11Digest);
    }
    const rgbPng = path.join(tmp, "rgb8.png");
    fs.writeFileSync(rgbPng, encodePng(2, 1, Buffer.from([1, 2, 3, 4, 5, 6])));
    expect(await pngPixelDigest(rgbPng, { env: { PATH: "" } })).toMatch(/^[0-9a-f]{64}$/);

    // Regression: if X11 sees a transient changed frame (A) while confirmation
    // screenshot sees baseline (B), never cache A as baseline-equivalent.
    const frameB = path.join(tmp, "frame-b.png");
    const frameA = path.join(tmp, "frame-a.png");
    const countFile = path.join(tmp, "confirm-count");
    fs.writeFileSync(frameB, encodePng(1, 1, rgb(9, 9, 9)));
    fs.writeFileSync(frameA, encodePng(1, 1, rgb(1, 1, 1)));
    const bin = writeCapture([
      `for a in "$@"; do out="$a"; done`,
      `n=$(cat "${countFile}" 2>/dev/null || echo 0)`,
      `n=$((n + 1)); echo "$n" > "${countFile}"`,
      `if [ "$n" -eq 1 ]; then /bin/cp "${frameB}" "$out"; else /bin/cp "${frameA}" "$out"; fi`,
    ].join("\n"));
    const changed = await desktopWait({
      display: disp.display,
      mode: { type: "changed", baselinePath: frameB },
      timeoutMs: 3_000,
      env: toolEnv(bin),
    });
    expect(changed).toMatchObject({ reason: "changed", samples: 2 });
  } finally {
    await stopXvfb(disp.pid);
  }
}, 20_000);

it("accepts TrueColor (class 4) X11 visuals and falls back on DirectColor (class 5)", () => {
  const makeSetupReply = (visualClass: number): Buffer => {
    // 40-byte header + 8-byte pixmap format + 40-byte screen + 8-byte depth + 24-byte visual = 120 bytes
    const buf = Buffer.alloc(120);
    buf[0] = 1; // success
    buf.writeUInt16LE(0, 24); // vendorLen = 0
    buf[28] = 1; // screenCount = 1
    buf[29] = 1; // formatCount = 1
    buf[30] = 0; // imageByteOrder = LSBFirst
    // Format entry at offset 40: depth=24, bpp=32
    buf[40] = 24;
    buf[41] = 32;
    // Screen at offset 48: root=1, width=320, height=240, rootVisual=0x21, rootDepth=24, depthCount=1
    buf.writeUInt32LE(1, 48);
    buf.writeUInt16LE(320, 48 + 20);
    buf.writeUInt16LE(240, 48 + 22);
    buf.writeUInt32LE(0x21, 48 + 32);
    buf[48 + 38] = 24;
    buf[48 + 39] = 1;
    // Depth at offset 88: depth=24, visualCount=1
    buf[88] = 24;
    buf.writeUInt16LE(1, 88 + 2);
    // Visual at offset 96: visualId=0x21, class, bitsPerRgb=8, R/G/B masks
    buf.writeUInt32LE(0x21, 96);
    buf[96 + 4] = visualClass;
    buf[96 + 5] = 8;
    buf.writeUInt32LE(0x00ff_0000, 96 + 8);
    buf.writeUInt32LE(0x0000_ff00, 96 + 12);
    buf.writeUInt32LE(0x0000_00ff, 96 + 16);
    return buf;
  };
  expect(parseSetupScreen(makeSetupReply(4))).toEqual({
    root: 1,
    width: 320,
    height: 240,
    msbFirst: false,
    rShift: 16,
    gShift: 8,
    bShift: 0,
  });
  expect(parseSetupScreen(makeSetupReply(5))).toBeUndefined();
});
