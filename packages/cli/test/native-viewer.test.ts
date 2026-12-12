import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSession, updateSession, processIdentityMatches, withSessionVncLock, readHumanLease, sessionDataDir,
  HumanLeaseHeldError, releaseHumanLease, acquireAgentPermit, releaseAgentPermit,
} from "@pickforge/lab-core";
import {
  startXvfb, stopXvfb, findOnPath, startNativeViewerHost, findNativeViewerHost,
  stopNativeViewerHost, requestNativeViewerHost, sessionViewerDir, readViewerLaunchRecord,
  stopSessionViewer, destroyDesktopSession, prepareViewerLaunch, removeViewerLaunch, withViewerDir, writeViewerPrivateFile, validNativeViewerHost,
  startHumanTakeover,
  type XvfbHandle, type NativeViewerHostIdentity,
} from "@pickforge/lab-desktop-linux";
import { ensureCliBuilt } from "./build-once.js";
import { createViewerFakes, monitor, type ViewerFakes } from "./viewer-fakes.js";
import { unusedTestDisplay } from "../../desktop-linux/test/test-resources.js";
import { detectNativeViewer, nativeViewerVersion, nativeViewerProtocolVersion, nativeViewerLauncher } from "../src/viewer/native.js";
import { readViewerLines } from "../src/viewer/native-host.js";

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL("../dist/pickforge-lab.js", import.meta.url));
const available = findOnPath("Xvfb") !== null;
let root: string;
let fakes: ViewerFakes;
let env: NodeJS.ProcessEnv;
let sessionId: string;
let display: XvfbHandle;
let host: NativeViewerHostIdentity | undefined;

beforeAll(ensureCliBuilt, 300_000);
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-native-"));
  fakes = createViewerFakes(root);
  env = { ...process.env, PICKFORGE_HOME: root, PATH: `${fakes.binDir}:${process.env.PATH}` };
  delete env.WAYLAND_DISPLAY;
  delete env.HYPRLAND_INSTANCE_SIGNATURE;
  host = undefined;
  if (!available) return;
  display = await startXvfb({ display: unusedTestDisplay(), logDir: root, width: 640, height: 480, env });
  // Only the fake uses this nonexistent explicit host display; it never opens a window.
  env.DISPLAY = unusedTestDisplay();
  sessionId = (await createSession({ type: "desktop", status: "running", projectDir: root,
    desktop: { display: display.display, xvfbPid: display.pid, xvfbStartTimeTicks: display.startTimeTicks, width: 640, height: 480, homePolicy: "private" } }, env)).id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (available) {
    await stopSessionViewer(sessionId, undefined, env);
    await stopXvfb(display.pid, display.startTimeTicks);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

async function start(behavior: Parameters<ViewerFakes["installViewer"]>[0] = {}): Promise<NativeViewerHostIdentity> {
  const binary = fakes.installViewer({ version: nativeViewerVersion, ...behavior });
  host = await startNativeViewerHost({ sessionId, cliEntry, binary, version: nativeViewerVersion, env, readyMs: 4_000 });
  return host;
}

async function eventually(check: () => boolean): Promise<void> {
  for (let count = 0; count < 160; count++) {
    if (check()) return;
    await sleep(25);
  }
  expect(check()).toBe(true);
}

function rawRequest(value: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(host!.socket);
    socket.setTimeout(3_000, () => socket.destroy(new Error("socket timeout")));
    let result = "";
    socket.once("connect", () => socket.write(`${JSON.stringify(value)}\n`));
    socket.on("data", (chunk) => { result += chunk.toString(); });
    socket.once("end", () => resolve(JSON.parse(result)));
    socket.once("error", reject);
  });
}

describe.skipIf(!available)("native viewer host", () => {
  it("launches detached, verifies readiness, passes the caller env and exact capture flags, and reuses the host", async () => {
    const found = await start();
    expect(await findNativeViewerHost(sessionId, env)).toEqual(found);
    expect(await startNativeViewerHost({ sessionId, cliEntry, binary: fakes.installViewer(), version: nativeViewerVersion, env })).toEqual(found);
    const call = fakes.calls().find((entry) => entry.tool === "viewer")!;
    expect(call.display).toBe(env.DISPLAY);
    expect(call.wayland).toBeUndefined();
    expect(call.args).toEqual(["--display", display.display, "--xvfb-pid", String(display.pid),
      "--xvfb-start-ticks", String(display.startTimeTicks), "--width", "640", "--height", "480",
      "--class", `pickforge-viewer-${found.launchId}`, "--thumbnail-width", "384", "--placement", "self",
      "--label", `${sessionId} \u00b7 ${path.basename(root)}`]);
    expect(fs.statSync(sessionViewerDir(sessionId, env)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(found.socket).mode & 0o777).toBe(0o600);
    const record = await readViewerLaunchRecord(sessionId, found.launchId, env);
    expect(record).toMatchObject({ kind: "native", hostPid: found.pid, viewerPid: found.viewerPid, viewerStartTicks: found.viewerStartTicks });
    await requestNativeViewerHost(found, { op: "expand" });
    await requestNativeViewerHost(found, { op: "collapse" });
    await eventually(() => fakes.calls().filter((entry) => entry.cmd === "setMode").length === 2);
    expect(fakes.calls().filter((entry) => entry.cmd === "setMode").map(({ cmd, mode, width, height }) => ({ cmd, mode, width, height }))).toEqual([
      { cmd: "setMode", mode: "expanded", width: undefined, height: undefined },
      { cmd: "setMode", mode: "thumbnail", width: undefined, height: undefined },
    ]);
    await requestNativeViewerHost(found, { op: "shutdown" });
    await eventually(() => !processIdentityMatches({ pid: found.viewerPid, startTicks: found.viewerStartTicks }));
  }, 20_000);

  it("holds viewer control from CLI startup and cleans up under the teardown lock", async () => {
    const binary = fakes.installViewer({ version: nativeViewerVersion });
    host = await startNativeViewerHost({ sessionId, cliEntry, binary, version: nativeViewerVersion, env, control: true });
    await expect.poll(() => readHumanLease(sessionId, env), { timeout: 5_000 }).toMatchObject({ inputTransport: "viewer" });
    await eventually(() => fakes.calls().some((entry) => entry.cmd === "control" && entry.state === "granted"));
    await stopNativeViewerHost(sessionId, env);
    expect(await readHumanLease(sessionId, env)).toBeUndefined();
    expect(processIdentityMatches({ pid: host.viewerPid, startTicks: host.viewerStartTicks })).toBe(false);
  }, 20_000);

  it("recovers a stale lease before taking control at CLI startup", async () => {
    await startHumanTakeover(sessionId, { transport: "viewer", registryEnv: env, env });
    const stale = { ...await readHumanLease(sessionId, env), ownerPid: 999_999, ownerStartTicks: undefined,
      expiresAt: new Date(0).toISOString() };
    fs.writeFileSync(path.join(sessionDataDir(sessionId, env), "human.lease.json"), JSON.stringify(stale));
    const binary = fakes.installViewer({ version: nativeViewerVersion });
    host = await startNativeViewerHost({ sessionId, cliEntry, binary, version: nativeViewerVersion, env, control: true });
    await expect.poll(() => readHumanLease(sessionId, env), { timeout: 5_000 })
      .toMatchObject({ inputTransport: "viewer", ownerPid: host.pid });
    await stopNativeViewerHost(sessionId, env);
    expect(await readHumanLease(sessionId, env)).toBeUndefined();
  }, 20_000);

  it("leaves a stale lease in place when beforeStaleRelease fails during CLI control startup (#369)", async () => {
    await startHumanTakeover(sessionId, { transport: "viewer", registryEnv: env, env });
    const stale = {
      ...await readHumanLease(sessionId, env),
      ownerPid: 999_999,
      ownerStartTicks: undefined,
      expiresAt: new Date(0).toISOString(),
    };
    fs.writeFileSync(path.join(sessionDataDir(sessionId, env), "human.lease.json"), JSON.stringify(stale));
    const binary = fakes.installViewer({ version: nativeViewerVersion });
    await expect(
      startNativeViewerHost({
        sessionId,
        cliEntry,
        binary,
        version: nativeViewerVersion,
        env,
        control: true,
        beforeStaleRelease: async () => {
          throw new Error("cdp restore unavailable");
        },
      }),
    ).rejects.toThrow("cdp restore unavailable");
    expect(await readHumanLease(sessionId, env)).toMatchObject({ leaseId: stale.leaseId });
  }, 20_000);

  it("refuses control while a live lease is held and keeps the open viewer", async () => {
    const previous = await start();
    const takeover = await startHumanTakeover(sessionId, { transport: "viewer", registryEnv: env, env });
    const binary = fakes.installViewer({ version: nativeViewerVersion });
    await expect(startNativeViewerHost({ sessionId, cliEntry, binary, version: nativeViewerVersion, env, control: true }))
      .rejects.toBeInstanceOf(HumanLeaseHeldError);
    expect(processIdentityMatches({ pid: previous.pid, startTicks: previous.startTicks })).toBe(true);
    expect(await readHumanLease(sessionId, env)).toMatchObject({ leaseId: takeover.leaseId, ownerPid: process.pid });
    await releaseHumanLease(sessionId, takeover.leaseId, env);
  }, 20_000);

  it("replaces a live host from a different CLI version when no lease is held", async () => {
    const binary = fakes.installViewer({ version: "0.0.0", ignoreShutdown: true });
    const previous = await startNativeViewerHost({ sessionId, cliEntry, binary, version: "0.0.0", env });
    let observedReservation: Awaited<ReturnType<typeof readHumanLease>>;
    let done = false;
    const poll = (async () => {
      while (!done && observedReservation === undefined) {
        const lease = await readHumanLease(sessionId, env).catch(() => undefined);
        if (lease?.reservationOnly === true) observedReservation = lease;
        else await sleep(15);
      }
    })();
    const next = await start().finally(() => { done = true; });
    await poll;
    expect(observedReservation).toBeDefined();
    expect(observedReservation?.reservationOnly).toBe(true);
    expect(observedReservation?.inputTransport).toBeUndefined();
    expect(next.pid).not.toBe(previous.pid);
    expect(next.version).toBe(nativeViewerVersion);
    expect(processIdentityMatches({ pid: previous.pid, startTicks: previous.startTicks })).toBe(false);
    expect(await readHumanLease(sessionId, env)).toBeUndefined();
  }, 20_000);

  it("keeps a malformed lease fail-closed while a live native viewer exists, and clears it once stopped (#371)", async () => {
    const binary = fakes.installViewer({ version: "0.0.0" });
    const previous = await startNativeViewerHost({ sessionId, cliEntry, binary, version: "0.0.0", env });
    const leaseFile = path.join(path.dirname(sessionViewerDir(sessionId, env)), "human.lease.json");
    fs.writeFileSync(leaseFile, "{malformed", "utf8");
    await expect(start()).rejects.toThrow("Could not recover stale human lease");
    expect(processIdentityMatches({ pid: previous.pid, startTicks: previous.startTicks })).toBe(true);
    expect(fs.readFileSync(leaseFile, "utf8")).toBe("{malformed");

    // Once the live viewer host exits, recovery safely clears the malformed lease.
    await stopNativeViewerHost(sessionId, env);
    const next = await start();
    expect(next.version).toBe(nativeViewerVersion);
    expect(await readHumanLease(sessionId, env)).toBeUndefined();
  }, 20_000);

  it("refuses to replace a version-mismatched host that holds a live human lease (#371)", async () => {
    const binary = fakes.installViewer({ version: "0.0.0" });
    const previous = await startNativeViewerHost({
      sessionId, cliEntry, binary, version: "0.0.0", env, control: true,
    });
    await expect.poll(() => readHumanLease(sessionId, env), { timeout: 5_000 })
      .toMatchObject({ inputTransport: "viewer", ownerPid: previous.pid });
    const heldLease = (await readHumanLease(sessionId, env))!;
    await expect(start()).rejects.toBeInstanceOf(HumanLeaseHeldError);
    // Read-only `watch` must also propagate HumanLeaseHeldError instead of attaching to the old host.
    fakes.installViewer({ version: nativeViewerVersion });
    const cli = await execFileAsync(process.execPath, [cliEntry, "watch", "--session", sessionId, "--json"], { env })
      .then(() => ({ ok: true, out: "" }))
      .catch((error: { stdout?: string; stderr?: string }) => ({ ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}` }));
    expect(cli.ok).toBe(false);
    expect(cli.out).toContain("already under human control");
    expect(processIdentityMatches({ pid: previous.pid, startTicks: previous.startTicks })).toBe(true);
    expect(processIdentityMatches({ pid: previous.viewerPid, startTicks: previous.viewerStartTicks })).toBe(true);
    expect(await readHumanLease(sessionId, env)).toMatchObject({
      leaseId: heldLease.leaseId, ownerPid: previous.pid,
    });
    await stopNativeViewerHost(sessionId, env);
  }, 20_000);

  it("replaces a version-mismatched read-only host while an active agent permit is held (#371)", async () => {
    const binary = fakes.installViewer({ version: "0.0.0" });
    const previous = await startNativeViewerHost({ sessionId, cliEntry, binary, version: "0.0.0", env });
    const permit = await acquireAgentPermit(sessionId, env);
    try {
      const next = await start();
      expect(next.pid).not.toBe(previous.pid);
      expect(next.version).toBe(nativeViewerVersion);
      expect(processIdentityMatches({ pid: previous.pid, startTicks: previous.startTicks })).toBe(false);
    } finally {
      await releaseAgentPermit(permit);
    }
  }, 20_000);

  it("replaces a version-mismatched read-only host while a separate VNC lease is held (#371)", async () => {
    const binary = fakes.installViewer({ version: "0.0.0" });
    const previous = await startNativeViewerHost({ sessionId, cliEntry, binary, version: "0.0.0", env });
    const vncLease = await startHumanTakeover(sessionId, { transport: "x11vnc", registryEnv: env, env });
    try {
      const next = await start();
      expect(next.pid).not.toBe(previous.pid);
      expect(next.version).toBe(nativeViewerVersion);
      expect(processIdentityMatches({ pid: previous.pid, startTicks: previous.startTicks })).toBe(false);
      expect(await readHumanLease(sessionId, env)).toMatchObject({
        leaseId: vncLease.leaseId, ownerPid: process.pid,
      });
    } finally {
      await releaseHumanLease(sessionId, vncLease.leaseId, env);
    }
  }, 20_000);

  it("refuses to replace a version-mismatched read-only host while an unrelated viewer lease is held (#371)", async () => {
    const binary = fakes.installViewer({ version: "0.0.0" });
    const previous = await startNativeViewerHost({ sessionId, cliEntry, binary, version: "0.0.0", env });
    const otherViewerLease = await startHumanTakeover(sessionId, { transport: "viewer", registryEnv: env, env });
    try {
      await expect(start()).rejects.toBeInstanceOf(HumanLeaseHeldError);
      expect(processIdentityMatches({ pid: previous.pid, startTicks: previous.startTicks })).toBe(true);
      expect(await readHumanLease(sessionId, env)).toMatchObject({
        leaseId: otherViewerLease.leaseId,
        inputTransport: "viewer",
      });
    } finally {
      await releaseHumanLease(sessionId, otherViewerLease.leaseId, env);
      await stopNativeViewerHost(sessionId, env);
    }
  }, 20_000);

  it("rejects unknown, prototype, input, grant and takeover socket operations", async () => {
    await start();
    for (const op of ["unknown", "__proto__", "constructor", "takeControl", "control", "key", "pointer"]) {
      expect(await rawRequest({ op })).toEqual({ ok: false, error: "unknown-operation" });
    }
    expect(await rawRequest({ op: "requestTakeover" })).toEqual({ ok: false, error: "invalid-request" });
    expect(await rawRequest({ op: "status", cmd: "control" })).toEqual({ ok: false, error: "invalid-request" });
    expect(await rawRequest({ op: 7 })).toEqual({ ok: false, error: "invalid-request" });
    expect(fakes.calls().some((entry) => entry.cmd === "control")).toBe(false);
  }, 20_000);

  it("installs the native Hyprland rule and rounds requested modes through compositor placement", async () => {
    fakes.installHyprctl();
    fakes.setState({ status: { configProvider: "lua" }, monitors: [monitor({ width: 600, height: 500 })] });
    env.HYPRLAND_INSTANCE_SIGNATURE = "native_test";
    env.XDG_RUNTIME_DIR = path.join(root, "runtime");
    await start();
    const install = fakes.calls().find((entry) => entry.tool === "hyprctl" && String(entry.args).includes("no_initial_focus"));
    expect(String(install?.args)).toContain(`^(brontes|pickforge)-viewer-${host!.launchId}$`);
    expect(String(install?.args)).toContain("float=true, pin=true, no_initial_focus=true");
    expect(String(fakes.calls().find((entry) => entry.tool === "viewer")?.args)).toContain("placement,host");
    fakes.cueViewer({ event: "expandRequested" });
    await eventually(() => fakes.calls().some((entry) => entry.cmd === "setMode" && entry.mode === "expanded"));
    expect(fakes.calls().find((entry) => entry.cmd === "setMode")).toMatchObject({ width: 540, height: 432 });
    fakes.cueViewer({ event: "collapseRequested" });
    await eventually(() => fakes.calls().some((entry) => entry.cmd === "setMode" && entry.mode === "thumbnail"));
    const chunks = fakes.calls().filter((entry) => entry.tool === "hyprctl").map((entry) => String(entry.args));
    expect(chunks.some((chunk) => chunk.includes("enabled=false"))).toBe(true);
    expect(chunks.filter((chunk) => chunk.includes("window.resize")).length).toBe(2);
    expect(chunks.some((chunk) => chunk.includes("focuswindow"))).toBe(false);
    // The opacity rule outlives placement and ends with the host.
    expect(chunks.some((chunk) => chunk.includes("-opacity") && chunk.includes("enabled=false"))).toBe(false);
    await stopNativeViewerHost(sessionId, env);
    await eventually(() => fakes.calls().some((entry) => entry.tool === "hyprctl" &&
      String(entry.args).includes("-opacity") && String(entry.args).includes("enabled=false")));
  }, 20_000);

  it("destroys host and SIGTERM-ignoring viewer by recorded identity", async () => {
    await start({ ignoreSignals: true, ignoreShutdown: true });
    await destroyDesktopSession(sessionId, env);
    expect(processIdentityMatches({ pid: host!.pid, startTicks: host!.startTicks })).toBe(false);
    expect(processIdentityMatches({ pid: host!.viewerPid, startTicks: host!.viewerStartTicks })).toBe(false);
    expect(fakes.calls().some((entry) => entry.cmd === "status" && entry.code === "stopping")).toBe(true);
  }, 20_000);

  it("refuses stale readiness and socket identities, then stops by the saved launch record", async () => {
    await start();
    expect(validNativeViewerHost(null, sessionId, env)).toBe(false);
    expect(validNativeViewerHost({ ...host, socket: "/tmp/foreign.sock" }, sessionId, env)).toBe(false);
    await expect(requestNativeViewerHost({ ...host!, startTicks: host!.startTicks + 1 }, { op: "status" })).rejects.toThrow("identity");
    await expect(requestNativeViewerHost({ ...host!, socketIno: 1 }, { op: "status" })).rejects.toThrow("socket");
    await expect(requestNativeViewerHost({ ...host!, socketCtimeNs: "1" }, { op: "status" })).rejects.toThrow("socket");
    await expect(requestNativeViewerHost({ ...host!, socketCtimeNs: undefined }, { op: "status" })).rejects.toThrow("socket");
    await withViewerDir(sessionId, env, false, (directory) => writeViewerPrivateFile(directory, "host.json", JSON.stringify({ ...host, viewerStartTicks: host!.viewerStartTicks + 1 })));
    expect(await findNativeViewerHost(sessionId, env)).toBeUndefined();
    await expect(stopNativeViewerHost(sessionId, env)).rejects.toThrow("identity differs");
  }, 20_000);

  it("recovers dead readiness after prune and missing-record without blocking the next native launch", async () => {
    const first = await start();
    await stopNativeViewerHost(sessionId, env);
    expect(processIdentityMatches({ pid: first.pid, startTicks: first.startTicks })).toBe(false);
    await prepareViewerLaunch(sessionId, env);
    expect(fs.existsSync(path.join(sessionViewerDir(sessionId, env), "host.json"))).toBe(false);
    expect(fs.existsSync(first.socket)).toBe(false);

    // Reproduce readiness left after the browser fallback pruned the launch.
    const second = await start();
    expect(second.launchId).not.toBe(first.launchId);
    await stopNativeViewerHost(sessionId, env);
    expect(processIdentityMatches({ pid: second.pid, startTicks: second.startTicks })).toBe(false);
    await withViewerDir(sessionId, env, false, (directory) => directory.unlinkChild("host.json"));
    await removeViewerLaunch(sessionId, second.launchId, env);
    await withViewerDir(sessionId, env, false, (directory) => writeViewerPrivateFile(directory, "host.json", JSON.stringify(second)));
    await stopNativeViewerHost(sessionId, env);
    expect(fs.existsSync(path.join(sessionViewerDir(sessionId, env), "host.json"))).toBe(false);
    expect(fs.existsSync(second.socket)).toBe(false);

    const third = await start();
    expect(third.launchId).not.toBe(second.launchId);
  }, 20_000);

  it("waits for the session lock before removing dead readiness", async () => {
    const previous = await start();
    await stopNativeViewerHost(sessionId, env);
    const readiness = path.join(sessionViewerDir(sessionId, env), "host.json");
    await withViewerDir(sessionId, env, false, (directory) => writeViewerPrivateFile(directory, "host.json", JSON.stringify(previous)));
    let stopped: Promise<void> | undefined;
    // A concurrent start holds this lock while it publishes new readiness.
    await withSessionVncLock(sessionId, env, async () => {
      stopped = stopNativeViewerHost(sessionId, env);
      await sleep(300);
      expect(fs.existsSync(readiness)).toBe(true);
    });
    await stopped;
    expect(fs.existsSync(readiness)).toBe(false);
  }, 20_000);

  it.each(["stop", "remove"])("refuses dead readiness whose socket was replaced on %s", async (cleanup) => {
    const previous = await start();
    await stopNativeViewerHost(sessionId, env);
    fs.rmSync(previous.socket, { force: true });
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(previous.socket, resolve));
    try {
      // ext4 gives the replacement the freed inode number (#404); record that on any filesystem.
      const replaced = fs.lstatSync(previous.socket);
      const stale = { ...previous, socketIno: replaced.ino, socketDev: replaced.dev };
      await withViewerDir(sessionId, env, false, (directory) => writeViewerPrivateFile(directory, "host.json", JSON.stringify(stale)));
      const cleaned = cleanup === "stop" ? stopNativeViewerHost(sessionId, env) : removeViewerLaunch(sessionId, previous.launchId, env);
      await expect(cleaned).rejects.toThrow("Unsafe stale viewer socket");
      expect(fs.existsSync(previous.socket)).toBe(true);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  }, 20_000);

  it("keeps the socket of dead readiness without a ctime, then starts again", async () => {
    const previous = await start();
    await stopNativeViewerHost(sessionId, env);
    // Leave a socket with no listener, as a dead older host does. Node removes
    // a listening socket's path on close, so keep a second link to it.
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(previous.socket, resolve));
    fs.linkSync(previous.socket, `${previous.socket}.keep`);
    await new Promise((resolve) => server.close(resolve));
    fs.renameSync(`${previous.socket}.keep`, previous.socket);
    const { socketCtimeNs: _, ...legacy } = previous;
    await withViewerDir(sessionId, env, false, (directory) => writeViewerPrivateFile(directory, "host.json", JSON.stringify(legacy)));
    await stopNativeViewerHost(sessionId, env);
    expect(fs.existsSync(path.join(sessionViewerDir(sessionId, env), "host.json"))).toBe(false);
    expect(fs.lstatSync(previous.socket).isSocket()).toBe(true);
    // The next start replaces the leftover socket and records its own.
    const next = await start();
    expect(next.launchId).not.toBe(previous.launchId);
    expect(fs.lstatSync(next.socket, { bigint: true }).ctimeNs.toString()).toBe(next.socketCtimeNs);
  }, 20_000);

  it.each([{ readyVersion: "0.0.0" }, { noReady: true }])("cleans failed readiness %j", async (behavior) => {
    await expect(start(behavior)).rejects.toThrow(/startup|readiness/);
    for (const call of fakes.calls().filter((entry) => entry.tool === "viewer")) {
      expect(fs.existsSync(`/proc/${call.pid}`)).toBe(false);
    }
  }, 20_000);

  it("refuses an unowned display before spawning the host", async () => {
    await updateSession(sessionId, { desktop: { display: display.display, xvfbPid: process.pid, xvfbStartTimeTicks: 1 } }, env);
    await expect(start()).rejects.toThrow("verified");
    expect(fakes.calls()).toEqual([]);
  });
});

it("detects only a graphical, version-matched native viewer", async () => {
  env.DISPLAY = ":45678";
  env.PATH = fakes.binDir;
  const launcher = nativeViewerLauncher(cliEntry);
  expect(await launcher.available(env)).toBe(false);
  expect(await launcher.launch(sessionId, env)).toBeUndefined();
  expect(await detectNativeViewer(env)).toBeNull();
  const binary = fakes.installViewer({ version: nativeViewerVersion });
  expect(await detectNativeViewer(env)).toBe(binary);
  expect(await launcher.available(env)).toBe(true);
  expect(await detectNativeViewer({ ...env, DISPLAY: undefined })).toBeNull();
  expect(await launcher.launch(sessionId, { ...env, DISPLAY: undefined })).toBeUndefined();
  fakes.installViewer({ version: "0.0.0" });
  expect(await detectNativeViewer(env)).toBeNull();
  expect(await launcher.launch(sessionId, env)).toBeUndefined();
  // Same package version as an older release, but missing or mismatched protocol version (#491).
  fakes.installViewer({ version: nativeViewerVersion, protocolVersion: null });
  expect(await detectNativeViewer(env)).toBeNull();
  expect(await launcher.launch(sessionId, env)).toBeUndefined();
  fakes.installViewer({ version: nativeViewerVersion, protocolVersion: nativeViewerProtocolVersion + 1 });
  expect(await detectNativeViewer(env)).toBeNull();
  expect(await launcher.launch(sessionId, env)).toBeUndefined();
});

it("prefers a version-matched brontes-viewer alias over pickforge-viewer", async () => {
  env.DISPLAY = ":45678";
  env.PATH = fakes.binDir;
  fakes.installViewer({ version: nativeViewerVersion });
  const brontesViewer = path.join(fakes.binDir, "brontes-viewer");
  fs.writeFileSync(
    brontesViewer,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "brontes-viewer ${nativeViewerVersion}"; exit 0; fi\nif [ "$1" = "--protocol-version" ]; then echo "brontes-viewer-protocol ${nativeViewerProtocolVersion}"; exit 0; fi\nexit 1\n`,
    { mode: 0o755 },
  );
  expect(await detectNativeViewer(env)).toBe(brontesViewer);
});

it("keeps TypeScript and Rust native viewer protocol versions in sync (#491)", () => {
  const protocolRs = fs.readFileSync(
    fileURLToPath(new URL("../../../crates/pickforge-viewer/src/protocol.rs", import.meta.url)),
    "utf8",
  );
  const match = protocolRs.match(/^pub const PROTOCOL_VERSION: u32 = (\d+);$/m);
  expect(match?.[1]).toBe(String(nativeViewerProtocolVersion));
});

it("bounds stdio frames and ignores unknown event fields", () => {
  const messages: unknown[] = [];
  let failures = 0;
  const stream = new Readable({ read() {} });
  readViewerLines(stream, (message) => messages.push(message), () => failures++);
  stream.emit("data", Buffer.from('{"event":"future","extra":1}\n'));
  stream.emit("data", Buffer.alloc(65_537, 120));
  expect(messages).toEqual([{ event: "future", extra: 1 }]);
  expect(failures).toBe(1);
});
