import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, updateSession, processIdentityMatches, readProcessIdentity, acquireHumanLease, readHumanLease, releaseHumanLease } from "@pickforge/lab-core";
import {
  startXvfb, stopXvfb, findOnPath, findNativeViewerHost, requestNativeViewerHost,
  withSessionVncLock, followNativeViewerRequest, pulseNativeViewer, withViewerDir, writeViewerPrivateFile, sessionViewerDir,
  lstatViewerSocket, viewerSocketIdentity,
  type NativeViewerHostIdentity, type XvfbHandle,
} from "@pickforge/lab-desktop-linux";
import { runNativeViewerHost, type NativeHostOptions } from "../src/viewer/native-host.js";
import { createViewerFakes, monitor, type ViewerFakes, type FakeViewerBehavior } from "./viewer-fakes.js";
import { unusedTestDisplay } from "../../desktop-linux/test/test-resources.js";
import { nativeViewerVersion } from "../src/viewer/native.js";
import { publishStackGroup, readStackGroup, stackDir, STACK_PEEK, type StackMember } from "../src/viewer/stack.js";
import { buildMoveLua, THUMBNAIL_MARGIN } from "../src/viewer/hyprland.js";

const available = findOnPath("Xvfb") !== null;
let root: string;
let fakes: ViewerFakes;
let display: XvfbHandle;
let sessionId: string;
let running: Promise<number> | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-host-"));
  fakes = createViewerFakes(root);
  vi.stubEnv("PICKFORGE_HOME", root);
  vi.stubEnv("PATH", `${fakes.binDir}:${process.env.PATH}`);
  vi.stubEnv("DISPLAY", unusedTestDisplay());
  vi.stubEnv("WAYLAND_DISPLAY", "");
  vi.stubEnv("HYPRLAND_INSTANCE_SIGNATURE", "");
  running = undefined;
  if (!available) return;
  display = await startXvfb({ display: unusedTestDisplay(), logDir: root, width: 640, height: 480 });
  sessionId = (await createSession({ type: "desktop", projectDir: root, status: "running", desktop: {
    display: display.display, xvfbPid: display.pid, xvfbStartTimeTicks: display.startTimeTicks, width: 640, height: 480, homePolicy: "private",
  } })).id;
});
afterEach(async () => {
  // Only the owned fake child is stopped. This in-process host is the test worker.
  for (const call of fakes.calls().filter((entry) => entry.tool === "viewer")) {
    const identity = readProcessIdentity(Number(call.pid));
    if (identity !== undefined && processIdentityMatches(identity)) process.kill(identity.pid, "SIGKILL");
  }
  await running?.catch(() => {});
  if (available) await stopXvfb(display.pid, display.startTimeTicks);
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
async function start(options: Partial<NativeHostOptions> = {}, behavior: FakeViewerBehavior = {}): Promise<NativeViewerHostIdentity> {
  const binary = fakes.installViewer({ version: nativeViewerVersion, ...behavior });
  running = runNativeViewerHost({ session: sessionId, binary, viewerVersion: nativeViewerVersion,
    _spawnWatchdog: () => ({ kill() {} }), _takeoverOptions: { heartbeatMs: 100, ttlMs: 5_000 }, ...options });
  for (let count = 0; count < 200; count++) {
    const host = await findNativeViewerHost(sessionId);
    if (host !== undefined) return host;
    await sleep(25);
  }
  throw new Error("Source host did not become ready");
}
async function until(check: () => boolean, timeoutMs = 2_500): Promise<void> {
  for (let count = 0; count < timeoutMs / 25 && !check(); count++) await sleep(25);
  expect(check()).toBe(true);
}

describe.skipIf(!available)("native host source behavior", () => {
  it("handles socket modes, session end, unknown events, and a clean close", async () => {
    const host = await start();
    await requestNativeViewerHost(host, { op: "expand" });
    await requestNativeViewerHost(host, { op: "collapse" });
    fakes.cueViewer({ event: "futureEvent", ignored: true });
    fakes.cueViewer({ event: "mode", mode: "fullscreen" });
    await expect.poll(async () => {
      const response = await requestNativeViewerHost(host, { op: "status" });
      return response.ok ? response.mode : undefined;
    }).toBe("fullscreen");
    await updateSession(sessionId, { status: "stopped" });
    await until(() => fakes.calls().some((entry) => entry.cmd === "sessionEnded"));
    expect(await requestNativeViewerHost(host, { op: "status" })).toMatchObject({ mode: "fullscreen", sessionEnded: true });
    fakes.cueViewer({ event: "sessionEnded", reason: "xvfb-gone" });
    fakes.cueViewer({ event: "closed" });
    expect(await running).toBe(0);
  }, 15_000);

  it("cancels its record poll when shutdown happens under the teardown lock", async () => {
    const host = await start();
    let release!: () => void;
    let acquired!: () => void;
    const held = new Promise<void>((resolve) => { acquired = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const lock = withSessionVncLock(sessionId, process.env, async () => { acquired(); await released; });
    try {
      await held;
      await updateSession(sessionId, { title: "closing" });
      const sentinels = (): number => fs.readdirSync(path.join(root, "sessions")).filter((name) => name.includes(".ensure-vnc.lock.")).length;
      await until(() => sentinels() === 2);
      await requestNativeViewerHost(host, { op: "shutdown" });
      expect(await running).toBe(0);
      await until(() => sentinels() === 1);
    } finally { release(); await lock; }
  }, 15_000);

  it("fails startup for a viewer readiness identity mismatch", async () => {
    const binary = fakes.installViewer({ readyPid: 1, version: nativeViewerVersion });
    running = runNativeViewerHost({ session: sessionId, binary, viewerVersion: nativeViewerVersion });
    await expect(running).rejects.toThrow("readiness identity");
  });
});

describe.skipIf(!available)("native host viewer stack", () => {
  const instance = "test_native";
  let runtime: string;
  beforeEach(() => {
    runtime = path.join(root, "runtime");
    fs.mkdirSync(runtime, { mode: 0o700 });
    fakes.installHyprctl();
    fakes.setState({ status: { configProvider: "lua" }, monitors: [monitor()] });
    vi.stubEnv("HYPRLAND_INSTANCE_SIGNATURE", instance);
    vi.stubEnv("XDG_RUNTIME_DIR", runtime);
  });
  const memberFile = (launchId: string): string => path.join(stackDir({ xdgRuntimeDir: runtime, instance }), `${launchId}.json`);
  const readMember = (launchId: string): StackMember | undefined =>
    fs.existsSync(memberFile(launchId)) ? JSON.parse(fs.readFileSync(memberFile(launchId), "utf8")) as StackMember : undefined;
  const evals = (): string[] => fakes.calls().filter((entry) => entry.tool === "hyprctl" && (entry.args as string[])[2] === "eval")
    .map((entry) => (entry.args as string[])[3]!);
  const moved = (y: number, x: number): boolean => evals().includes(buildMoveLua("0xabc001", { x, y }));

  it("joins after mapping, fans out on hover, folds after leave, and leaves the stack while expanded", async () => {
    const host = await start();
    await until(() => readMember(host.launchId) !== undefined);
    const own = readMember(host.launchId)!;
    expect(own).toMatchObject({ launchId: host.launchId, sessionId, hostPid: host.pid, monitor: 0, mode: "thumbnail", hover: false, width: 384, height: 288 });
    expect(fs.statSync(memberFile(host.launchId)).mode & 0o777).toBe(0o600);
    const x = 1920 - 384 - THUMBNAIL_MARGIN;
    const top0 = 1080 - 288 - THUMBNAIL_MARGIN;
    // A newer live member stacked after this host: this host becomes the back card.
    const other = "f".repeat(32);
    const identity = readProcessIdentity(process.pid)!;
    fs.writeFileSync(memberFile(other), JSON.stringify({ ...own, launchId: other, sessionId: "desk-ffffff", hostPid: identity.pid,
      hostStartTicks: identity.startTicks, stackedAt: new Date(Math.max(Date.now(), Date.parse(own.stackedAt) + 1)).toISOString() }), { mode: 0o600 });
    await until(() => moved(top0 - STACK_PEEK, x));
    fakes.cueViewer({ event: "hover", inside: true });
    await until(() => readMember(host.launchId)?.hover === true);
    await until(() => moved(top0 - 288, x));
    fakes.cueViewer({ event: "hover", inside: false });
    await sleep(100);
    expect(readMember(host.launchId)?.hover).toBe(true);
    await until(() => readMember(host.launchId)?.hover === false);
    await until(() => evals().filter((lua) => lua === buildMoveLua("0xabc001", { x, y: top0 - STACK_PEEK })).length === 2);
    fakes.cueViewer({ event: "expandRequested" });
    await until(() => fakes.calls().some((entry) => entry.cmd === "setMode" && entry.mode === "expanded"));
    expect(readMember(host.launchId)?.mode).toBe("away");
    fakes.cueViewer({ event: "collapseRequested" });
    await until(() => fakes.calls().some((entry) => entry.cmd === "setMode" && entry.mode === "thumbnail"));
    await until(() => readMember(host.launchId)?.mode === "thumbnail");
    expect(Date.parse(readMember(host.launchId)!.stackedAt)).toBeGreaterThan(Date.parse(readMember(other)!.stackedAt));
    // A repeated collapse neither places nor raises the window, and keeps the slot.
    const stackedAt = readMember(host.launchId)!.stackedAt;
    const placements = evals().length;
    expect((await requestNativeViewerHost(host, { op: "collapse" })).ok).toBe(true);
    await sleep(200);
    expect(evals()).toHaveLength(placements);
    expect(readMember(host.launchId)!.stackedAt).toBe(stackedAt);
    // Every dispatch went to this host's own window.
    expect(evals().filter((lua) => lua.includes("address:")).every((lua) => lua.includes("address:0xabc001") && !lua.includes(other))).toBe(true);
    expect(controlCommands()).toEqual([]);
    expect(await readHumanLease(sessionId)).toBeUndefined();
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
    expect(readMember(host.launchId)).toBeUndefined();
  }, 20_000);

  it("sends deduplicated setStackInfo updates across collapse, fan-out, front promotion, and expand (#535)", async () => {
    const host = await start();
    const stackInfos = (): Array<{ count: number; fanned: boolean; front: boolean }> =>
      fakes
        .calls()
        .filter((entry) => entry.cmd === "setStackInfo")
        .map((entry) => ({
          count: entry.count as number,
          fanned: entry.fanned as boolean,
          front: entry.front as boolean,
        }));
    await until(() => stackInfos().some((info) => info.count === 1 && !info.fanned && info.front));
    const own = readMember(host.launchId)!;

    // Add a newer peer so this card becomes the back card in a 2-card collapsed stack.
    const other = "e".repeat(32);
    const identity = readProcessIdentity(process.pid)!;
    fs.writeFileSync(
      memberFile(other),
      JSON.stringify({
        ...own,
        launchId: other,
        sessionId: "desk-eeeeee",
        hostPid: identity.pid,
        hostStartTicks: identity.startTicks,
        stackedAt: new Date(Math.max(Date.now(), Date.parse(own.stackedAt) + 10)).toISOString(),
      }),
      { mode: 0o600 },
    );
    await until(() => stackInfos().some((info) => info.count === 2 && !info.fanned && !info.front));

    // Hovering fans the stack out.
    fakes.cueViewer({ event: "hover", inside: true });
    await until(() => stackInfos().some((info) => info.count === 2 && info.fanned && !info.front));

    // Expanding leaves the stack and clears the badge.
    fakes.cueViewer({ event: "expandRequested" });
    await until(() => fakes.calls().some((entry) => entry.cmd === "setMode" && entry.mode === "expanded"));
    await until(() => {
      const last = stackInfos().at(-1);
      return last !== undefined && last.count === 1 && !last.fanned && last.front;
    });

    // Collapsing back promotes this card to the front of the 2-card collapsed stack.
    fakes.cueViewer({ event: "collapseRequested" });
    await until(() => {
      const last = stackInfos().at(-1);
      return last !== undefined && last.count === 2 && !last.fanned && last.front;
    });

    // No consecutive duplicate setStackInfo commands were emitted.
    const all = stackInfos();
    for (let i = 1; i < all.length; i++) {
      expect(all[i]).not.toEqual(all[i - 1]);
    }

    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  }, 20_000);

  it("hides and restores a PiP card via host ops and viewer events without granting control (#534)", async () => {
    const host = await start();
    await until(() => readMember(host.launchId) !== undefined);
    const fullHeight = readMember(host.launchId)!.height;
    expect(fullHeight).toBeGreaterThan(STACK_PEEK);

    // Hide via host socket op: sends setHidden(true), resizes to 32 px strip, never grants control.
    const hiddenResp = await requestNativeViewerHost(host, { op: "hide" });
    expect(hiddenResp).toMatchObject({ ok: true, mode: "thumbnail", hidden: true });
    await until(() => fakes.calls().some((entry) => entry.cmd === "setHidden" && entry.hidden === true));
    await until(() => readMember(host.launchId)?.height === STACK_PEEK);
    expect(controlCommands()).toEqual([]);
    expect(await readHumanLease(sessionId)).toBeUndefined();

    // Restore via viewer event: resizes back to full thumbnail height.
    fakes.cueViewer({ event: "hidden", hidden: false });
    await until(() => readMember(host.launchId)?.height === fullHeight);
    expect(await requestNativeViewerHost(host, { op: "status" })).toMatchObject({ ok: true, hidden: false });

    // Hide via viewer event, then show via host op.
    fakes.cueViewer({ event: "hidden", hidden: true });
    await until(() => readMember(host.launchId)?.height === STACK_PEEK);
    const shownResp = await requestNativeViewerHost(host, { op: "show" });
    expect(shownResp).toMatchObject({ ok: true, mode: "thumbnail", hidden: false });
    await until(() => fakes.calls().some((entry) => entry.cmd === "setHidden" && entry.hidden === false));
    await until(() => readMember(host.launchId)?.height === fullHeight);
    expect(controlCommands()).toEqual([]);

    // Failed Hyprland resize still pauses capture immediately, reconciles collapsed
    // height on restack once resize recovers, and keeps Show usable (#534).
    fakes.setState({ status: { configProvider: "lua" }, monitors: [monitor()], evalFailOn: "window.resize" });
    expect(await requestNativeViewerHost(host, { op: "hide" })).toMatchObject({ ok: true, hidden: true });
    expect(await requestNativeViewerHost(host, { op: "status" })).toMatchObject({ ok: true, hidden: true });
    expect(readMember(host.launchId)?.height).toBe(fullHeight);
    fakes.setState({ status: { configProvider: "lua" }, monitors: [monitor()] });
    // Trigger a stack restack without a new user click: hidden geometry reconciles to STACK_PEEK.
    const triggerFile = path.join(stackDir({ xdgRuntimeDir: runtime, instance }), "restack-trigger.tmp");
    fs.writeFileSync(triggerFile, "");
    fs.rmSync(triggerFile, { force: true });
    await until(() => readMember(host.launchId)?.height === STACK_PEEK);
    expect(await requestNativeViewerHost(host, { op: "show" })).toMatchObject({ ok: true, hidden: false });
    await until(() => readMember(host.launchId)?.height === fullHeight);

    // Group stack hide/show publishes monitor-scoped group state so peers in the stack follow.
    expect(await requestNativeViewerHost(host, { op: "hideStack" })).toMatchObject({ ok: true, hidden: true });
    await until(() => readMember(host.launchId)?.height === STACK_PEEK);
    expect(await requestNativeViewerHost(host, { op: "showStack" })).toMatchObject({ ok: true, hidden: false });
    await until(() => readMember(host.launchId)?.height === fullHeight);

    // Active human control refuses hide.
    await take();
    await expect(requestNativeViewerHost(host, { op: "hide" })).rejects.toThrow("Viewer host refused");
    fakes.cueViewer({ event: "returnRequested", reason: "button" });
    await until(() => fakes.calls().some((entry) => entry.cmd === "control" && entry.state === "revoked"));

    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  }, 20_000);

  it("keeps a group Show pending across a temporary monitor lookup failure and restores peer cards once lookup recovers (#534)", async () => {
    const host1 = await start();
    await until(() => readMember(host1.launchId) !== undefined);
    const fullHeight = readMember(host1.launchId)!.height;

    // Register a second session and start a second stacked card on the same monitor.
    const session2 = (await createSession({
      type: "desktop",
      projectDir: root,
      desktop: { display: display.display, xvfbPid: display.pid, xvfbStartTimeTicks: display.startTimeTicks },
    })).id;
    await updateSession(session2, { status: "running" });
    const binary2 = fakes.installViewer({ version: nativeViewerVersion });
    const running2 = runNativeViewerHost({
      session: session2,
      binary: binary2,
      viewerVersion: nativeViewerVersion,
      _spawnWatchdog: () => ({ kill() {} }),
      _takeoverOptions: { heartbeatMs: 100, ttlMs: 5_000 },
    });
    let host2: NativeViewerHostIdentity | undefined;
    for (let count = 0; count < 200; count++) {
      host2 = await findNativeViewerHost(session2);
      if (host2 !== undefined) break;
      await sleep(25);
    }
    expect(host2).toBeDefined();
    // Register both viewer windows in Hyprland's client list on monitor 0.
    const dualClients = [
      { address: "0xabc001", class: `pickforge-viewer-${host1.launchId}`, pid: host1.viewerPid, floating: true, monitor: 0 },
      { address: "0xabc002", class: `pickforge-viewer-${host2!.launchId}`, pid: host2!.viewerPid, floating: true, monitor: 0 },
    ];
    fs.writeFileSync(fakes.clientsFile, JSON.stringify(dualClients));
    await until(() => readMember(host2!.launchId) !== undefined);
    const fullHeight2 = readMember(host2!.launchId)!.height;
    expect(fullHeight2).toBeGreaterThan(STACK_PEEK);

    // Group-hide the stack from card 1: both cards hide to 32 px strips.
    expect(await requestNativeViewerHost(host1, { op: "hideStack" })).toMatchObject({ ok: true, hidden: true });
    await until(() => readMember(host1.launchId)?.height === STACK_PEEK);
    await until(() => readMember(host2!.launchId)?.height === STACK_PEEK);

    // Simulate a temporary Hyprland monitor lookup failure during one-click Show on card 1.
    fs.writeFileSync(fakes.clientsFile, "[]");
    fakes.cueViewer({ event: "hidden", hidden: false, targetClass: `pickforge-viewer-${host1.launchId}` });
    await expect.poll(async () => {
      const status = await requestNativeViewerHost(host1, { op: "status" });
      return status.ok ? status.hidden : undefined;
    }).toBe(false);
    // Card 2 must stay hidden while card 1 cannot verify its monitor.
    await sleep(150);
    expect(await requestNativeViewerHost(host2!, { op: "status" })).toMatchObject({ ok: true, hidden: true });

    // Restore monitor lookup: card 1 retries, verifies monitor 0, publishes Show, and card 2 restores.
    fs.writeFileSync(fakes.clientsFile, JSON.stringify(dualClients));
    await expect.poll(() => readMember(host1.launchId)?.height, { timeout: 3_000 }).toBe(fullHeight);
    await expect.poll(() => readMember(host2!.launchId)?.height, { timeout: 3_000 }).toBe(fullHeight2);
    expect(await requestNativeViewerHost(host2!, { op: "status" })).toMatchObject({ ok: true, hidden: false });

    // Repeat with card 1 moving to monitor 1 before monitor lookup recovers:
    // the pending Show must be cancelled so card 2 on monitor 0 stays hidden (#534).
    fakes.setState({
      status: { configProvider: "lua" },
      monitors: [monitor({ id: 0 }), monitor({ id: 1, x: 1920, focused: false })],
    });
    expect(await requestNativeViewerHost(host1, { op: "hideStack" })).toMatchObject({ ok: true, hidden: true });
    await until(() => readMember(host1.launchId)?.height === STACK_PEEK);
    await until(() => readMember(host2!.launchId)?.height === STACK_PEEK);

    fs.writeFileSync(fakes.clientsFile, "[]");
    fakes.cueViewer({ event: "hidden", hidden: false, targetClass: `pickforge-viewer-${host1.launchId}` });
    await expect.poll(async () => {
      const status = await requestNativeViewerHost(host1, { op: "status" });
      return status.ok ? status.hidden : undefined;
    }).toBe(false);

    // Card 1 moved to monitor 1 when lookup recovers: card 1 must regain its full
    // height locally while card 2 on monitor 0 stays hidden (#534).
    fs.writeFileSync(fakes.clientsFile, JSON.stringify([
      { address: "0xabc001", class: `pickforge-viewer-${host1.launchId}`, pid: host1.viewerPid, floating: true, monitor: 1 },
      { address: "0xabc002", class: `pickforge-viewer-${host2!.launchId}`, pid: host2!.viewerPid, floating: true, monitor: 0 },
    ]));
    await expect.poll(() => readMember(host1.launchId)?.monitor, { timeout: 3_000 }).toBe(1);
    await expect.poll(() => readMember(host1.launchId)?.height, { timeout: 3_000 }).toBe(fullHeight);
    await sleep(200);
    expect(await requestNativeViewerHost(host2!, { op: "status" })).toMatchObject({ ok: true, hidden: true });

    // Move card 1 back to monitor 0, re-hide both cards, then simulate monitor 0 on the
    // retry lookup followed by monitor 1 during the retry resize: card 1 must move to
    // monitor 1 at full height without restoring card 2 or adopting monitor 0's group (#534).
    fs.writeFileSync(fakes.clientsFile, JSON.stringify(dualClients));
    const trigger1 = path.join(stackDir({ xdgRuntimeDir: runtime, instance }), "restack-move-back-1.tmp");
    fs.writeFileSync(trigger1, "");
    fs.rmSync(trigger1, { force: true });
    await expect.poll(() => readMember(host1.launchId)?.monitor, { timeout: 3_000 }).toBe(0);
    expect(await requestNativeViewerHost(host1, { op: "hideStack" })).toMatchObject({ ok: true, hidden: true });
    await until(() => readMember(host1.launchId)?.height === STACK_PEEK);
    await until(() => readMember(host2!.launchId)?.height === STACK_PEEK);
    // Let post-hide restacks settle before clearing clients so only host1 queries during Show.
    await sleep(150);

    const emptyClientQueries = (): number =>
      fakes.calls().filter((entry) => entry.tool === "hyprctl" && entry.emptyClients === true).length;

    fs.writeFileSync(fakes.clientsFile, "[]");
    const queriesBeforeShow = emptyClientQueries();
    fakes.cueViewer({ event: "hidden", hidden: false, targetClass: `pickforge-viewer-${host1.launchId}` });
    await expect.poll(async () => {
      const status = await requestNativeViewerHost(host1, { op: "status" });
      return status.ok ? status.hidden : undefined;
    }).toBe(false);
    // Wait until setStackHidden finishes its failed lookup and the first retry ticks while clients is empty.
    await expect.poll(emptyClientQueries, { timeout: 3_000 }).toBeGreaterThanOrEqual(queriesBeforeShow + 3);
    await sleep(50);
    const movedClients = [
      { address: "0xabc001", class: `pickforge-viewer-${host1.launchId}`, pid: host1.viewerPid, floating: true, monitor: 1 },
      { address: "0xabc002", class: `pickforge-viewer-${host2!.launchId}`, pid: host2!.viewerPid, floating: true, monitor: 0 },
    ];
    fakes.setClientsSequence([dualClients, movedClients]);
    await expect.poll(() => readMember(host1.launchId)?.monitor, { timeout: 3_000 }).toBe(1);
    await expect.poll(() => readMember(host1.launchId)?.height, { timeout: 3_000 }).toBe(fullHeight);
    await sleep(200);
    expect(await requestNativeViewerHost(host2!, { op: "status" })).toMatchObject({ ok: true, hidden: true });
    // Subsequent group toggles on monitor 0 must not affect card 1 on monitor 1.
    expect(await requestNativeViewerHost(host2!, { op: "showStack" })).toMatchObject({ ok: true, hidden: false });
    await until(() => readMember(host2!.launchId)?.height === fullHeight2);
    expect(await requestNativeViewerHost(host2!, { op: "hideStack" })).toMatchObject({ ok: true, hidden: true });
    await until(() => readMember(host2!.launchId)?.height === STACK_PEEK);
    await sleep(150);
    expect(await requestNativeViewerHost(host1, { op: "status" })).toMatchObject({ ok: true, hidden: false });
    expect(readMember(host1.launchId)?.height).toBe(fullHeight);

    // Delayed Show must not override a newer Hide from card 2 on the same monitor (#534).
    fs.writeFileSync(fakes.clientsFile, JSON.stringify(dualClients));
    const trigger2 = path.join(stackDir({ xdgRuntimeDir: runtime, instance }), "restack-move-back-2.tmp");
    fs.writeFileSync(trigger2, "");
    fs.rmSync(trigger2, { force: true });
    await expect.poll(() => readMember(host1.launchId)?.monitor, { timeout: 3_000 }).toBe(0);
    expect(await requestNativeViewerHost(host1, { op: "hideStack" })).toMatchObject({ ok: true, hidden: true });
    await until(() => readMember(host1.launchId)?.height === STACK_PEEK);
    await until(() => readMember(host2!.launchId)?.height === STACK_PEEK);
    await sleep(150);

    fs.writeFileSync(fakes.clientsFile, "[]");
    const queriesBeforeDelayedShow = emptyClientQueries();
    fakes.cueViewer({ event: "hidden", hidden: false, targetClass: `pickforge-viewer-${host1.launchId}` });
    await expect.poll(async () => {
      const status = await requestNativeViewerHost(host1, { op: "status" });
      return status.ok ? status.hidden : undefined;
    }).toBe(false);
    await expect.poll(emptyClientQueries, { timeout: 3_000 }).toBeGreaterThanOrEqual(queriesBeforeDelayedShow + 3);
    await sleep(50);
    // While card 1's Show is still pending (clients lookup failing), card 2 publishes
    // a newer Hide on monitor 0; once lookup recovers, card 1's delayed Show must yield.
    await publishStackGroup({ xdgRuntimeDir: runtime, instance }, 0, host2!.launchId, true);
    fs.writeFileSync(fakes.clientsFile, JSON.stringify(dualClients));
    // Card 1's delayed Show must yield to card 2's newer Hide instead of overriding it.
    await expect.poll(async () => {
      const status = await requestNativeViewerHost(host1, { op: "status" });
      return status.ok ? status.hidden : undefined;
    }, { timeout: 3_000 }).toBe(true);
    await expect.poll(() => readMember(host1.launchId)?.height, { timeout: 3_000 }).toBe(STACK_PEEK);
    expect(await requestNativeViewerHost(host2!, { op: "status" })).toMatchObject({ ok: true, hidden: true });

    // Shift+H (`stackHiddenRequested`) uses the same monitor and epoch guard (#534).
    await sleep(150);
    fs.writeFileSync(fakes.clientsFile, "[]");
    const queriesBeforeShiftH = emptyClientQueries();
    fakes.cueViewer({ event: "stackHiddenRequested", hidden: false, targetClass: `pickforge-viewer-${host1.launchId}` });
    await expect.poll(async () => {
      const status = await requestNativeViewerHost(host1, { op: "status" });
      return status.ok ? status.hidden : undefined;
    }).toBe(false);
    await expect.poll(emptyClientQueries, { timeout: 3_000 }).toBeGreaterThanOrEqual(queriesBeforeShiftH + 3);
    await sleep(50);
    await publishStackGroup({ xdgRuntimeDir: runtime, instance }, 0, host2!.launchId, true);
    fs.writeFileSync(fakes.clientsFile, JSON.stringify(dualClients));
    await expect.poll(async () => {
      const status = await requestNativeViewerHost(host1, { op: "status" });
      return status.ok ? status.hidden : undefined;
    }, { timeout: 3_000 }).toBe(true);
    await expect.poll(() => readMember(host1.launchId)?.height, { timeout: 3_000 }).toBe(STACK_PEEK);
    expect(await requestNativeViewerHost(host2!, { op: "status" })).toMatchObject({ ok: true, hidden: true });

    // Moving a group-hidden card onto another monitor with hidden peers clears group
    // ownership: Shift+H must show only the moved card and leave destination peers hidden (#534).
    const destPeerId = "d".repeat(32);
    await publishStackGroup({ xdgRuntimeDir: runtime, instance }, 1, destPeerId, true);
    fs.writeFileSync(fakes.clientsFile, JSON.stringify(movedClients));
    const triggerDest = path.join(stackDir({ xdgRuntimeDir: runtime, instance }), "restack-move-dest.tmp");
    fs.writeFileSync(triggerDest, "");
    fs.rmSync(triggerDest, { force: true });
    await expect.poll(() => readMember(host1.launchId)?.monitor, { timeout: 3_000 }).toBe(1);
    await sleep(100);
    const showCmdsBefore = fakes.calls().filter((entry) => entry.cmd === "setHidden" && entry.hidden === false).length;
    fakes.cueViewer({ event: "stackHiddenRequested", hidden: false, targetClass: `pickforge-viewer-${host1.launchId}` });
    await expect.poll(() => readMember(host1.launchId)?.height, { timeout: 3_000 }).toBe(fullHeight);
    await expect.poll(
      () => fakes.calls().filter((entry) => entry.cmd === "setHidden" && entry.hidden === false).length,
      { timeout: 3_000 },
    ).toBeGreaterThan(showCmdsBefore);
    await sleep(150);
    expect(await readStackGroup({ xdgRuntimeDir: runtime, instance }, 1)).toMatchObject({ hidden: true });
    expect(await requestNativeViewerHost(host2!, { op: "status" })).toMatchObject({ ok: true, hidden: true });

    await requestNativeViewerHost(host1, { op: "shutdown" });
    await requestNativeViewerHost(host2!, { op: "shutdown" });
    await running;
    await running2;
  }, 20_000);

  it("reconciles local Show and Hide back to the viewer after a queued host Show (#534)", async () => {
    const host = await start();
    await until(() => readMember(host.launchId) !== undefined);
    expect(await requestNativeViewerHost(host, { op: "hide" })).toMatchObject({ ok: true, hidden: true });
    await until(() => readMember(host.launchId)?.height === STACK_PEEK);

    // Slow down compositor work so a host Show queues behind an in-flight resize,
    // and local Show + Hide viewer events arrive before the queue drains.
    fakes.setState({ status: { configProvider: "lua" }, monitors: [monitor()], evalDelayMs: 250 });
    const showPending = requestNativeViewerHost(host, { op: "show" });
    await sleep(30);
    fakes.cueViewer({ event: "hidden", hidden: false });
    fakes.cueViewer({ event: "hidden", hidden: true });
    await showPending;

    await expect.poll(async () => {
      const status = await requestNativeViewerHost(host, { op: "status" });
      return status.ok ? status.hidden : undefined;
    }, { timeout: 3_000 }).toBe(true);
    await expect.poll(() => readMember(host.launchId)?.height, { timeout: 3_000 }).toBe(STACK_PEEK);
    // Final command sent to the Rust viewer must reconcile back to hidden=true so capture stays paused.
    await expect.poll(
      () => fakes.calls().filter((entry) => entry.cmd === "setHidden").at(-1)?.hidden,
      { timeout: 3_000 },
    ).toBe(true);

    fakes.setState({ status: { configProvider: "lua" }, monitors: [monitor()] });
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  }, 15_000);

  it("keeps the viewer expanded when a newer request waits behind a timed-out one", async () => {
    const host = await start();
    await until(() => readMember(host.launchId) !== undefined);
    const first = await requestNativeViewerHost(host, { op: "requestTakeover", message: "First", timeoutMs: 250 });
    expect(first.ok).toBe(true);
    // A slow placement holds the queue; the second request waits behind it,
    // and the first one times out before the second one registers.
    fakes.setState({ status: { configProvider: "lua" }, monitors: [monitor()], evalDelayMs: 150 });
    fakes.cueViewer({ event: "expandRequested" });
    await sleep(50);
    // The reply can miss the client's 2 s limit on a loaded host; the viewer commands are the evidence.
    void requestNativeViewerHost(host, { op: "requestTakeover", message: "Second", timeoutMs: 10_000 }).catch(() => {});
    await until(() => fakes.calls().some((entry) => entry.cmd === "attention" && entry.message === "Second"), 10_000);
    await sleep(1_500);
    const modes = fakes.calls().filter((entry) => entry.cmd === "setMode").map((entry) => entry.mode);
    expect(modes.at(-1)).toBe("expanded");
    expect(fakes.calls().filter((entry) => entry.cmd === "attention").at(-1)).toMatchObject({ message: "Second" });
    expect(readMember(host.launchId)?.mode).toBe("away");
    fakes.setState({ status: { configProvider: "lua" }, monitors: [monitor()] });
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  }, 20_000);
});

async function take(): Promise<string> {
  fakes.cueViewer({ event: "takeRequested" });
  await until(() => fakes.calls().some((entry) => entry.cmd === "control" && entry.state === "granted"));
  return (await readHumanLease(sessionId))!.leaseId;
}

function controlCommands(): Array<Record<string, unknown>> {
  return fakes.calls().filter((entry) => entry.cmd === "control");
}

describe.skipIf(!available)("native host human control", () => {
  it("grants and renews the same lease, then returns through normal cleanup", async () => {
    const host = await start();
    const leaseId = await take();
    await until(() => controlCommands().filter((entry) => entry.state === "granted").length >= 3);
    expect(controlCommands().filter((entry) => entry.state === "granted")).toEqual(
      expect.arrayContaining([expect.objectContaining({ leaseId, grantMs: 200 })]));
    expect(new Set(controlCommands().map((entry) => entry.leaseId))).toEqual(new Set([leaseId]));
    fakes.cueViewer({ event: "returnRequested", reason: "button" });
    await expect.poll(() => readHumanLease(sessionId), { timeout: 4_000 }).toBeUndefined();
    expect(controlCommands().at(-1)).toMatchObject({ state: "revoked", leaseId, reason: "returned" });
    const count = controlCommands().length;
    await sleep(250);
    expect(controlCommands()).toHaveLength(count);
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  });

  it("takes the lease at explicit CLI startup after readiness", async () => {
    const host = await start({ control: true });
    await until(() => controlCommands().some((entry) => entry.state === "granted"));
    expect(await readHumanLease(sessionId)).toMatchObject({ inputTransport: "viewer", viewerPid: host.viewerPid, viewerStartTicks: host.viewerStartTicks });
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
    expect(await readHumanLease(sessionId)).toBeUndefined();
  });

  it("holds the startup lease before readiness without granting early input", async () => {
    const binary = fakes.installViewer({ version: nativeViewerVersion, noReady: true });
    running = runNativeViewerHost({ session: sessionId, binary, viewerVersion: nativeViewerVersion, control: true,
      _spawnWatchdog: () => ({ kill() {} }), _takeoverOptions: { heartbeatMs: 100, ttlMs: 5_000 } });
    await expect.poll(() => readHumanLease(sessionId), { timeout: 2_000 }).toMatchObject({ inputTransport: "viewer" });
    expect(controlCommands()).toEqual([]);
    await until(() => fakes.calls().some((entry) => entry.tool === "viewer"));
    fakes.cueViewer({ event: "ready", version: nativeViewerVersion,
      pid: fakes.calls().find((entry) => entry.tool === "viewer")!.pid, backend: "x11", scale: 1 });
    await until(() => controlCommands().some((entry) => entry.state === "granted"));
    const host = (await findNativeViewerHost(sessionId))!;
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
    expect(await readHumanLease(sessionId)).toBeUndefined();
  });

  it("ends control while teardown holds the session lock", async () => {
    const host = await start();
    await take();
    await withSessionVncLock(sessionId, process.env, async () => {
      await requestNativeViewerHost(host, { op: "shutdown" });
      await running;
      expect(await readHumanLease(sessionId)).toBeUndefined();
    });
  });

  it("answers unavailable without changing another human lease", async () => {
    const host = await start();
    const lease = await acquireHumanLease(sessionId);
    fakes.cueViewer({ event: "takeRequested" });
    await until(() => controlCommands().length > 0);
    expect(controlCommands()).toEqual([expect.objectContaining({ state: "revoked", leaseId: "", reason: "unavailable" })]);
    expect((await readHumanLease(sessionId))?.leaseId).toBe(lease.leaseId);
    await releaseHumanLease(sessionId, lease.leaseId);
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  });

  it("exits non-zero and reports a failed startup take", async () => {
    const lease = await acquireHumanLease(sessionId);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const binary = fakes.installViewer({ version: nativeViewerVersion });
      running = runNativeViewerHost({ session: sessionId, binary, viewerVersion: nativeViewerVersion, control: true });
      expect(await running).toBe(1);
      expect(stderr).toHaveBeenCalledWith("Native viewer could not take control");
      expect((await readHumanLease(sessionId))?.leaseId).toBe(lease.leaseId);
    } finally { stderr.mockRestore(); await releaseHumanLease(sessionId, lease.leaseId); }
  });

  it.each([false, true])("revokes a lost lease with noControlAck=%s", async (noControlAck) => {
    const host = await start({}, { noControlAck });
    const leaseId = await take();
    const started = Date.now();
    await releaseHumanLease(sessionId, leaseId);
    await until(() => controlCommands().some((entry) => entry.reason === "lease-lost"));
    expect(Date.now() - started).toBeLessThan(500);
    if (noControlAck) {
      await running;
      expect(Date.now() - started).toBeLessThan(1_600);
      expect(processIdentityMatches({ pid: host.viewerPid, startTicks: host.viewerStartTicks })).toBe(false);
    } else {
      await sleep(1_100);
      expect(processIdentityMatches({ pid: host.viewerPid, startTicks: host.viewerStartTicks })).toBe(true);
      await requestNativeViewerHost(host, { op: "shutdown" });
      await running;
    }
    expect(controlCommands().at(-1)).toMatchObject({ state: "revoked", leaseId, reason: "lease-lost" });
  });

  it.each(["close", "exit", "session"])("releases control on %s", async (path) => {
    const host = await start();
    await take();
    if (path === "close") {
      fakes.cueViewer({ event: "returnRequested", reason: "closed" });
      fakes.cueViewer({ event: "closed" });
    } else if (path === "exit") process.kill(host.viewerPid, "SIGKILL");
    else if (path === "session") await updateSession(sessionId, { status: "stopped" });
    else await requestNativeViewerHost(host, { op: "shutdown" });
    await expect.poll(() => readHumanLease(sessionId), { timeout: 4_000 }).toBeUndefined();
    if (path === "session") await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
    const reason = path === "close" ? "returned" : path === "session" ? "session-ended" : "stopping";
    if (path !== "exit") expect(controlCommands().at(-1)).toMatchObject({ state: "revoked", reason });
  }, 10_000);
});

async function rawRequest(host: NativeViewerHostIdentity, request: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    const socket = net.connect(host.socket);
    let body = "";
    socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => { body += chunk.toString(); });
    socket.once("end", () => resolve(JSON.parse(body)));
  });
}

describe.skipIf(!available)("native host request socket", () => {
  it("rejects every grant/input operation and malformed attention without acquiring a lease", async () => {
    const host = await start();
    for (const op of ["takeControl", "control", "takeRequested", "grant", "key", "pointer", "input"]) {
      expect(await rawRequest(host, { op })).toEqual({ ok: false, error: "unknown-operation" });
    }
    for (const message of ["x".repeat(501), "line\nbreak", "null\0byte", "delete\x7f", "c1\u0085"]) {
      expect(await rawRequest(host, { op: "requestTakeover", message, timeoutMs: 100 })).toEqual({ ok: false, error: "invalid-request" });
    }
    for (const timeoutMs of [-1, 1.5, 3_600_001, "100"]) {
      expect(await rawRequest(host, { op: "requestTakeover", message: "Help", timeoutMs })).toEqual({ ok: false, error: "invalid-request" });
    }
    expect(await rawRequest(host, { op: "status", grant: true })).toEqual({ ok: false, error: "invalid-request" });
    await requestNativeViewerHost(host, { op: "expand" });
    await requestNativeViewerHost(host, { op: "collapse" });
    expect(await readHumanLease(sessionId)).toBeUndefined();
    expect(controlCommands()).toEqual([]);
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  });

  it("expands without focus, sends attention, and uses literal notify-send argv", async () => {
    const notification = path.join(root, "notification.json");
    fs.writeFileSync(path.join(fakes.binDir, "notify-send"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(notification)}, JSON.stringify(process.argv.slice(2)));`, { mode: 0o755 });
    fakes.installHyprctl();
    fakes.setState({ status: { configProvider: "lua" }, monitors: [monitor()] });
    vi.stubEnv("HYPRLAND_INSTANCE_SIGNATURE", "test_native");
    vi.stubEnv("XDG_RUNTIME_DIR", path.join(root, "runtime"));
    const host = await start();
    const message = "Please help $(touch /never) `echo literal` <b>now</b>";
    const response = await requestNativeViewerHost(host, { op: "requestTakeover", message, timeoutMs: 2_000 });
    expect(response.ok && response.requestId).toBeTruthy();
    await until(() => fs.existsSync(notification));
    expect(JSON.parse(fs.readFileSync(notification, "utf8"))).toEqual([
      "--app-name=Pickforge Brontes", "--urgency=normal", "Pickforge Brontes needs your help", message.replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    ]);
    expect(fakes.calls()).toContainEqual(expect.objectContaining({ cmd: "attention", message }));
    expect(fakes.calls().filter((entry) => entry.tool === "hyprctl").every((entry) => !JSON.stringify(entry.args).includes("focuswindow"))).toBe(true);
    expect(await readHumanLease(sessionId)).toBeUndefined();
    if (!response.ok) throw new Error("Request failed");
    await requestNativeViewerHost(host, { op: "cancelRequest", requestId: response.requestId! });
    expect(fakes.calls().some((entry) => entry.cmd === "control")).toBe(false);
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  });

  it("works when notify-send is absent", async () => {
    fs.rmSync(path.join(fakes.binDir, "notify-send"));
    vi.stubEnv("PATH", fakes.binDir);
    const host = await start();
    const response = await requestNativeViewerHost(host, { op: "requestTakeover", message: "Help", timeoutMs: 5_000 });
    expect(response.ok).toBe(true);
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  });

  it.each(["returned", "timeout", "cancelled", "viewer_closed"] as const)("subscribes to %s and replays completion", async (outcome) => {
    const host = await start();
    const response = await requestNativeViewerHost(host, { op: "requestTakeover", message: "Help", timeoutMs: outcome === "timeout" ? 80 : 5_000 });
    if (!response.ok || response.requestId === undefined) throw new Error("Request failed");
    const controller = new AbortController();
    const pending = followNativeViewerRequest(host, response.requestId, { signal: controller.signal, timeoutMs: 5_000 });
    if (outcome === "returned") {
      await take();
      fakes.cueViewer({ event: "returnRequested", reason: "button" });
    } else if (outcome === "cancelled") controller.abort();
    else if (outcome === "viewer_closed") fakes.cueViewer({ event: "closed" });
    expect(await pending).toBe(outcome);
    if (outcome === "viewer_closed") { await running; return; }
    expect(await followNativeViewerRequest(host, response.requestId, { signal: new AbortController().signal, timeoutMs: 100 })).toBe(outcome);
    expect(await readHumanLease(sessionId)).toBeUndefined();
    if (outcome !== "returned") await until(() => fakes.calls().some((entry) => entry.cmd === "setMode" && entry.mode === "thumbnail"));
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  });

  it("cancels attention without collapsing or ending control after take", async () => {
    const host = await start();
    const response = await requestNativeViewerHost(host, { op: "requestTakeover", message: "Help", timeoutMs: 5_000 });
    if (!response.ok || response.requestId === undefined) throw new Error("Request failed");
    const leaseId = await take();
    await requestNativeViewerHost(host, { op: "cancelRequest", requestId: response.requestId });
    expect((await readHumanLease(sessionId))?.leaseId).toBe(leaseId);
    expect(fakes.calls().some((entry) => entry.cmd === "setMode" && entry.mode === "thumbnail")).toBe(false);
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  });
});

describe.skipIf(!available)("native host click pulse", () => {
  const pulses = (): unknown[] => fakes.calls().filter((entry) => entry.cmd === "pulse").map(({ cmd, x, y }) => ({ cmd, x, y }));

  it("forwards a pulse for the verified Xvfb and refuses any other", async () => {
    const host = await start();
    const target = { display: display.display, pid: display.pid, startTicks: display.startTimeTicks };
    await pulseNativeViewer(sessionId, target, { x: 12, y: 34 });
    await until(() => pulses().length === 1);
    expect(pulses()).toEqual([{ cmd: "pulse", x: 12, y: 34 }]);
    const pulse = { op: "pulse", x: 1, y: 2, xvfbPid: display.pid, xvfbStartTicks: display.startTimeTicks };
    expect(await rawRequest(host, { ...pulse, xvfbStartTicks: display.startTimeTicks + 1 })).toEqual({ ok: false, error: "operation-failed" });
    expect(await rawRequest(host, { ...pulse, xvfbPid: process.pid })).toEqual({ ok: false, error: "operation-failed" });
    for (const bad of [{ x: -1 }, { y: 1.5 }, { x: 32_768 }, { y: "2" }, { xvfbPid: 0 }, { button: 1 }]) {
      expect(await rawRequest(host, { ...pulse, ...bad })).toEqual({ ok: false, error: "invalid-request" });
    }
    await sleep(50);
    expect(pulses()).toHaveLength(1);
    expect(await readHumanLease(sessionId)).toBeUndefined();
    expect(controlCommands()).toEqual([]);
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  });

  it("writes the pulse without waiting for a host that never reads", async () => {
    const stuck: net.Socket[] = [];
    const server = net.createServer({ pauseOnConnect: true }, (socket) => { stuck.push(socket); });
    await withViewerDir(sessionId, process.env, true, async (directory) => {
      server.listen(directory.resolve("host.sock"));
      await once(server, "listening");
      fs.chmodSync(directory.resolve("host.sock"), 0o600);
      const stats = (await lstatViewerSocket(directory.resolve("host.sock")))!;
      const identity = readProcessIdentity(process.pid)!;
      await writeViewerPrivateFile(directory, "host.json", JSON.stringify({
        version: nativeViewerVersion, sessionId, launchId: "a".repeat(32), ...identity,
        viewerPid: identity.pid, viewerStartTicks: identity.startTicks,
        socket: path.join(sessionViewerDir(sessionId, process.env), "host.sock"), ...viewerSocketIdentity(stats),
      }));
    });
    try {
      const started = performance.now();
      await pulseNativeViewer(sessionId, { display: display.display, pid: display.pid, startTicks: display.startTimeTicks }, { x: 5, y: 6 });
      expect(performance.now() - started).toBeLessThan(250);
      await until(() => stuck.length === 1);
      const data = once(stuck[0]!, "data");
      stuck[0]!.resume();
      const [chunk] = await data as [Buffer];
      expect(JSON.parse(chunk.toString("utf8"))).toMatchObject({ op: "pulse", x: 5, y: 6, xvfbPid: display.pid });
    } finally {
      for (const socket of stuck) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("returns quickly without a viewer", async () => {
    const started = Date.now();
    await pulseNativeViewer(sessionId, { display: display.display, pid: display.pid, startTicks: display.startTimeTicks }, { x: 1, y: 1 });
    expect(Date.now() - started).toBeLessThan(300);
  });
});

describe.skipIf(!available)("native host under a long session home", () => {
  it("serves a request, a subscription and a pulse when the socket path passes the limit", async () => {
    // The host binds through a descriptor path; clients must connect the same way (#413).
    const shortSocket = path.join(sessionViewerDir(sessionId), "host.sock");
    const home = path.join(root, "h".repeat(Math.max(1, 115 - Buffer.byteLength(shortSocket))));
    fs.mkdirSync(home, { mode: 0o700 });
    vi.stubEnv("PICKFORGE_HOME", home);
    sessionId = (await createSession({ type: "desktop", projectDir: root, status: "running", desktop: {
      display: display.display, xvfbPid: display.pid, xvfbStartTimeTicks: display.startTimeTicks, width: 640, height: 480, homePolicy: "private",
    } })).id;
    const host = await start();
    expect(Buffer.byteLength(host.socket)).toBeGreaterThan(107);
    const response = await requestNativeViewerHost(host, { op: "requestTakeover", message: "Help", timeoutMs: 5_000 });
    if (!response.ok || response.requestId === undefined) throw new Error("Request failed");
    const controller = new AbortController();
    let ready = false;
    const pending = followNativeViewerRequest(host, response.requestId, { signal: controller.signal, timeoutMs: 5_000, onReady: () => { ready = true; } });
    await until(() => ready);
    controller.abort();
    expect(await pending).toBe("cancelled");
    await pulseNativeViewer(sessionId, { display: display.display, pid: display.pid, startTicks: display.startTimeTicks }, { x: 7, y: 8 });
    await until(() => fakes.calls().some((entry) => entry.cmd === "pulse" && entry.x === 7 && entry.y === 8));
    await requestNativeViewerHost(host, { op: "shutdown" });
    await running;
  });
});
