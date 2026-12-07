import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { listWindows } from "../src/apps.js";
import { acquireHumanLease, checkHumanLeaseBusy, createSession, HumanControlActiveError, ObservationTimeoutError } from "@pickforge/lab-core";
import { desktopWait } from "../src/wait.js";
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
  fs.writeFileSync(baseline, encodePng(1, 1, rgb(4, 4, 4)));
  const binDir = writeCapture(
    `for a in "$@"; do out="$a"; done\n/bin/cp "${baseline}" "$out"`,
  );
  writeBin(
    "bin/convert",
    "/bin/sleep 20\nexit 1",
  );
  writeBin(
    "bin/magick",
    "/bin/sleep 20\nexit 1",
  );
  const result = await desktopWait({
    display: ":219",
    mode: { type: "changed", baselinePath: baseline },
    timeoutMs: 250,
    env: { PATH: binDir },
  });
  expect(result.reason).toBe("timeout");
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
