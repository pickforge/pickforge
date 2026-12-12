import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach } from "vitest";
import { ensureCliBuilt } from "./build-once.js";
import { findProcessesWithEnv, killProcessesWithEnv } from "./env-process-sweep.js";

// Shared harness for the commands-*.test.ts files. Importing it registers the
// hooks below in the importing test file. Vitest loads it again for each test
// file, so its state, such as closedHomes and runningCli, stays per file.

const require = createRequire(import.meta.url);
export const { version } = require("../package.json") as { version: string };
export const cliPath = fileURLToPath(new URL("../dist/pickforge-lab.js", import.meta.url));

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MINI_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
export const FAKE_SERIAL = "emulator-5554";
export const PLANTED_TOKEN = `ghp_${"a".repeat(36)}`;

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

// A test that exceeds its timeout keeps running after vitest moves on. Its
// later CLI calls could create a session after afterEach destroyed the
// sessions and deleted the registry, so that Xvfb outlived the run (#262).
// afterEach closes the test's state homes to new CLI calls, waits a bounded
// time for the running ones, kills the survivors, destroys every session
// within a time limit, and keeps the registry on failure. Calls are keyed by
// PICKFORGE_HOME, so env copies are covered too. runCli records the first env
// of each home, so every test gets this cleanup. The CLI starts helpers such
// as adb in their own process groups, so killing its group misses them.
// Helpers inherit the test's unique PICKFORGE_HOME, so a last sweep kills
// every process that still carries it (#288).
const CLI_DRAIN_MS = 20_000;
const CLI_KILL_WAIT_MS = 2_000;
// Sessions are destroyed one after another. Each Xvfb or VNC group can wait
// 5 s after TERM and 1 s after KILL, the containment scope 3 s and 2 s, and
// each viewer process 1 s and 1 s. The processes in these tests exit on TERM,
// so destroys finish in a few seconds. The fake adb stops the fake emulator at
// once, so an Android destroy never waits its 30 s exit grace here. A destroy
// that needs it fails cleanup.
const CLI_DESTROY_MS = 20_000;
const HOME_SWEEP_MS = 2_000;
const closedHomes = new Set<string>();

interface RunningCli {
  home: string;
  child: ChildProcess;
  done: Promise<unknown>;
}

const runningCli = new Set<RunningCli>();

export function runCli(
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): Promise<CliResult> {
  const home = env.PICKFORGE_HOME ?? "";
  if (closedHomes.has(home)) {
    return Promise.reject(
      new Error(`CLI call after its test finished: ${args.join(" ")}`),
    );
  }
  if (path.isAbsolute(home) && !cleanupEnvs.has(home)) cleanupEnvs.set(home, env);
  const { child, result } = startCli(args, env, cwd);
  const entry = { home, child, done: result.catch(() => {}) };
  runningCli.add(entry);
  void entry.done.then(() => runningCli.delete(entry));
  return result;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function runningFor(home: string): RunningCli[] {
  return [...runningCli].filter((entry) => entry.home === home);
}

/** Settles when the promise settles or after ms, whichever comes first. */
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  const timer = new AbortController();
  await Promise.race([promise, sleep(ms, undefined, { signal: timer.signal }).catch(() => {})]);
  timer.abort();
}

/**
 * Waits for the home's CLI calls, then SIGKILLs the process group of each
 * survivor. Returns true when it had to kill a CLI call.
 */
async function stopRunningCli(home: string, deadline: number): Promise<boolean> {
  const running = runningFor(home);
  await settleWithin(Promise.all(running.map((entry) => entry.done)), deadline - Date.now());
  const survivors = runningFor(home);
  for (const { child } of survivors) {
    if (child.pid !== undefined) stopTestProcessGroup(child.pid, "SIGKILL");
  }
  await settleWithin(Promise.all(survivors.map((entry) => entry.done)), CLI_KILL_WAIT_MS);
  return survivors.length > 0;
}

/** Returns "pid cmdline" for each process, with the cmdline cut to 80 characters. */
function describeProcesses(pids: number[], cmdlines: Map<number, string>): string {
  return pids.map((pid) => `${pid} ${(cmdlines.get(pid) ?? "?").slice(0, 80)}`).join(", ");
}

/** Reads the cmdline of each process that carries `name=value`, before a sweep kills it. */
function cmdlinesWithEnv(name: string, value: string): Map<number, string> {
  const cmdlines = new Map<number, string>();
  for (const { pid } of findProcessesWithEnv(name, value)) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      cmdlines.set(pid, raw.split("\0").filter(Boolean).join(" "));
    } catch {
      // It exited after the scan.
    }
  }
  return cmdlines;
}

/** Runs `session destroy --all`, and kills it if it overruns CLI_DESTROY_MS. */
async function destroyAllSessions(env: Record<string, string>): Promise<CliResult> {
  const { child, result } = startCli(["session", "destroy", "--all"], env);
  let destroyed: CliResult | undefined;
  const done = result.then(
    (value) => {
      destroyed = value;
    },
    (error: unknown) => {
      destroyed = { code: null, stdout: "", stderr: String(error) };
    },
  );
  await settleWithin(done, CLI_DESTROY_MS);
  if (destroyed !== undefined) return destroyed;
  if (child.pid !== undefined) stopTestProcessGroup(child.pid, "SIGKILL");
  await settleWithin(done, CLI_KILL_WAIT_MS);
  return {
    code: null,
    stdout: "",
    stderr: `session destroy --all did not finish within ${CLI_DESTROY_MS} ms and was killed`,
  };
}

function startCli(
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): { child: ChildProcess; result: Promise<CliResult> } {
  // Its own process group lets cleanup kill the CLI and its helpers.
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const result = new Promise<CliResult>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, result };
}

export function parseJson(result: CliResult): Record<string, any> {
  try {
    return JSON.parse(result.stdout) as Record<string, any>;
  } catch (error) {
    throw new Error(
      `CLI did not print JSON (${(error as Error).message}); ` +
        `stdout: ${result.stdout}; stderr: ${result.stderr}`,
    );
  }
}

export function writeScript(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

interface EnvOptions {
  realPath?: boolean;
  bins?: Record<string, string>;
  extra?: Record<string, string>;
}

export function makeEnv(opts: EnvOptions = {}): Record<string, string> {
  const home = path.join(tmpDir, "home");
  const bin = path.join(tmpDir, "bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  // These tests exercise the browser fallback, even when CI has the native binary.
  writeScript(path.join(bin, "pickforge-viewer"), "exit 1");
  for (const [name, body] of Object.entries(opts.bins ?? {})) {
    writeScript(path.join(bin, name), body);
  }
  const pathParts = [bin];
  if (opts.realPath === true) {
    pathParts.push(process.env.PATH ?? "");
  }
  return {
    HOME: home,
    PICKFORGE_HOME: path.join(home, "state"),
    // Default new runs to the pre-#34 project-local layout so existing
    // fixtures/assertions in this file keep working; tests that exercise the
    // new "home" default explicitly override this via opts.extra.
    PICKFORGE_STORAGE_MODE: "project-local",
    PATH: pathParts.join(":"),
    ...opts.extra,
  };
}

export function makeProjectDir(name = "project"): string {
  const dir = path.join(tmpDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeDesktopSessionRecord(
  env: Record<string, string>,
  projectDir: string,
  display = ":987",
): string {
  const id = "desk-12345678";
  const dir = path.join(env.PICKFORGE_HOME, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    `${JSON.stringify({
      id,
      type: "desktop",
      createdAt: "2026-06-09T12:00:00.000Z",
      status: "running",
      projectDir,
      desktop: { display, homePolicy: "private", xvfbPid: 999_999_999, width: 1280, height: 800 },
    })}\n`,
  );
  return id;
}

export function stopTestProcessGroup(pid: number, signal: NodeJS.Signals = "SIGTERM"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The test command has already exited.
  }
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error("timed out waiting for test condition");
}

export function fakeReadyAdbEnv(
  opts: { logcat?: string } = {},
): { env: Record<string, string>; adbLog: string } {
  const adbLog = path.join(tmpDir, "adb-ready.log");
  const logcatFile = path.join(tmpDir, "adb-ready.logcat");
  fs.writeFileSync(logcatFile, `${opts.logcat ?? "I/App( 1): started"}\n`);
  const body = [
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
  ].join("\n");
  return { env: makeEnv({ bins: { adb: body } }), adbLog };
}

export function fakeAdbEnv(): { env: Record<string, string>; adbLog: string } {
  const adbLog = path.join(tmpDir, "adb.log");
  const body = [
    `printf '%s\\n' "$*" >> "${adbLog}"`,
    'case "$*" in',
    "  *\"screencap -p\"*) printf '\\211PNG\\r\\n\\032\\n' ;;",
    '  *"uiautomator dump"*) echo "UI hierchary dumped to: /sdcard/pickforge-lab-ui.xml" ;;',
    `  *"cat /sdcard/pickforge-lab-ui.xml"*) printf '<?xml version="1.0"?><hierarchy rotation="0"><node text="token=${PLANTED_TOKEN}" /></hierarchy>' ;;`,
    '  *"wm density"*) echo "Physical density: 440"; echo "Override density: 420" ;;',
    `  *"logcat -d"*) printf 'I/Auth( 123): authToken=${PLANTED_TOKEN}\\nI/App( 123): started\\n' ;;`,
    '  *"install -r"*) echo Success ;;',
    '  *resolve-activity*) echo "com.example.app/.MainActivity" ;;',
    '  *"dumpsys power"*) echo "  mWakefulness=Awake" ;;',
    '  *"am start"*) echo "Status: ok"; echo "LaunchState: COLD" ;;',
    "  *pidof*) echo 4242 ;;",
    "esac",
    "exit 0",
  ].join("\n");
  return { env: makeEnv({ bins: { adb: body } }), adbLog };
}

export function adbLogLines(adbLog: string): string[] {
  if (!fs.existsSync(adbLog)) {
    return [];
  }
  return fs.readFileSync(adbLog, "utf8").trim().split("\n");
}

interface FakeAndroidSdk {
  sdk: string;
  adbLog: string;
  pidFile: string;
  emulatorArgsLog: string;
}

export function makeFakeAndroidSdk(
  opts: { emulatorExits?: boolean; bootCompleted?: "0" | "1" } = {},
): FakeAndroidSdk {
  const root = path.join(tmpDir, "sdk");
  const pidFile = path.join(root, "emulator.pid");
  const adbLog = path.join(root, "adb.log");
  const emulatorArgsLog = path.join(root, "emulator.args");
  // The dedicated AVD lives where the emulator looks with makeEnv's HOME.
  const avdDir = path.join(tmpDir, "home", ".android", "avd");
  fs.mkdirSync(avdDir, { recursive: true });
  fs.writeFileSync(path.join(avdDir, "pickforge-avd.ini"), "avd.ini.encoding=UTF-8\n");
  writeScript(
    path.join(root, "emulator", "emulator"),
    opts.emulatorExits === true
      ? "exit 1"
      : `printf '%s\\n' "$*" >> "${emulatorArgsLog}"\necho $$ > "${pidFile}"\nPATH=/usr/bin:/bin\nexec sleep 120`,
  );
  writeScript(
    path.join(root, "platform-tools", "adb"),
    [
      `printf '%s\\n' "$*" >> "${adbLog}"`,
      'case "$*" in',
      `  *getprop*) echo ${opts.bootCompleted ?? "1"} ;;`,
      '  devices) printf "List of devices attached\\n" ;;',
      // Shell builtins only: PATH may hold just the fake bin directory.
      `  *"emu kill"*) [ -f "${pidFile}" ] && read -r pid < "${pidFile}" && kill "$pid" 2>/dev/null ;;`,
      "esac",
      "exit 0",
    ].join("\n"),
  );
  return { sdk: root, adbLog, pidFile, emulatorArgsLog };
}

export function writeSyntheticRun(
  projectDir: string,
  runId: string,
  overrides: Record<string, unknown> = {},
): void {
  const dir = path.join(projectDir, ".picklab", "runs", runId);
  fs.mkdirSync(path.join(dir, "screenshots"), { recursive: true });
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  const manifest = {
    runId,
    slug: "synthetic",
    createdAt: "2026-06-09T12:00:00.000Z",
    status: "completed",
    artifacts: [
      {
        type: "screenshot",
        name: "screenshot.png",
        path: "screenshots/screenshot.png",
        createdAt: "2026-06-09T12:00:01.000Z",
      },
    ],
    ...overrides,
  };
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

export let tmpDir: string;
/** First env passed to runCli for each PICKFORGE_HOME, until afterEach claims it. */
const cleanupEnvs = new Map<string, Record<string, string>>();

beforeAll(async () => {
  await ensureCliBuilt();
}, 300_000);

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-cmd-"));
});

/** Removes this test's homes from cleanupEnvs and closes them to new CLI calls. */
function claimTestHomes(dir: string): Map<string, Record<string, string>> {
  // makeEnv puts every home under tmpDir, so these homes are this test's.
  const envsByHome = new Map<string, Record<string, string>>();
  for (const [home, env] of cleanupEnvs) {
    if (!isInside(home, dir)) continue;
    cleanupEnvs.delete(home);
    closedHomes.add(home);
    envsByHome.set(home, env);
  }
  return envsByHome;
}

/** Kills processes left in one home and reports leaks. */
async function sweepHome(home: string, strict: boolean): Promise<string[]> {
  const failures: string[] = [];
  const cmdlines = strict ? cmdlinesWithEnv("PICKFORGE_HOME", home) : new Map<number, string>();
  const { killed, survivors } = await killProcessesWithEnv("PICKFORGE_HOME", home, HOME_SWEEP_MS);
  if (strict && killed.length > 0) {
    failures.push(
      `${home}: processes outlived session destroy: ${describeProcesses(killed, cmdlines)}`,
    );
  }
  if (survivors.length > 0) {
    failures.push(`${home}: processes survived SIGKILL: ${survivors.join(", ")}`);
  }
  return failures;
}

/** Drains CLI calls, destroys sessions, and sweeps one home. Returns failures. */
async function cleanupHome(
  home: string,
  env: Record<string, string>,
  deadline: number,
): Promise<string[]> {
  const failures: string[] = [];
  const forced = await stopRunningCli(home, deadline);
  const destroyed = await destroyAllSessions(env);
  if (destroyed.code !== 0) {
    failures.push(`${home}: ${destroyed.stdout}${destroyed.stderr}`.trim());
  }
  if (path.isAbsolute(home)) {
    // After a clean CLI run and destroy, no helper may outlive the session.
    // A killed CLI or a failed destroy already explains any leftovers.
    failures.push(...(await sweepHome(home, !forced && destroyed.code === 0)));
  }
  return failures;
}

afterEach(async () => {
  // Act only on this test's directory and homes. If this hook outlives its
  // timeout, the next test has already replaced tmpDir.
  const dir = tmpDir;
  const envsByHome = claimTestHomes(dir);
  const deadline = Date.now() + CLI_DRAIN_MS;
  const failures: string[] = [];
  for (const [home, env] of envsByHome) {
    failures.push(...(await cleanupHome(home, env, deadline)));
  }
  if (failures.length > 0) {
    // Keep the registry so surviving session processes stay findable. VNC
    // and the browser get a clean environment, so the sweep misses them.
    throw new Error(
      `Could not destroy test sessions; kept registry at ${dir}:\n${failures.join("\n")}`,
    );
  }
  fs.rmSync(dir, { recursive: true, force: true });
}, 60_000);
