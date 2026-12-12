import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  EndHumanTakeoverResult,
  HumanTakeoverHandle,
  OpenVncViewerResult,
} from "@pickforge/lab-desktop-linux";

const { startHumanTakeover, endHumanTakeover, renewHumanTakeover, openVncViewer, detectVncViewer, enterPlainBrowser, restoreCdpBrowser } =
  vi.hoisted(() => ({
    startHumanTakeover: vi.fn(),
    endHumanTakeover: vi.fn(),
    renewHumanTakeover: vi.fn(),
    openVncViewer: vi.fn(),
    detectVncViewer: vi.fn(),
    enterPlainBrowser: vi.fn(),
    restoreCdpBrowser: vi.fn(),
  }));

vi.mock("@pickforge/lab-browser", () => ({ enterPlainBrowser, restoreCdpBrowser }));

vi.mock("@pickforge/lab-desktop-linux", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@pickforge/lab-desktop-linux")>();
  return {
    ...actual,
    startHumanTakeover,
    endHumanTakeover,
    renewHumanTakeover,
    openVncViewer,
    detectVncViewer,
  };
});

// These tests cover the x11vnc control path, so no native viewer is found,
// even when one is on PATH.
vi.mock("../src/viewer/native.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/viewer/native.js")>()),
  detectNativeViewer: vi.fn(async () => null),
}));

import { createSession } from "@pickforge/lab-core";
import { watchDesktopSession, type SpawnWatchdogFn } from "../src/commands/watch.js";

let root: string;

// Every test must inject a fake watchdog spawner: the real one re-execs
// `process.argv[1]` (the vitest worker under test) with `internal
// takeover-watchdog` argv, which is a real, unwanted side effect in tests.
let watchdogKill: Mock<() => void>;
let spawnWatchdog: SpawnWatchdogFn;

type VncHandle = Extract<HumanTakeoverHandle, { transport?: "x11vnc" }>;

function fakeHandle(overrides: Partial<VncHandle> = {}): VncHandle {
  return {
    sessionId: "desk-aaaaaa11",
    leaseId: "lease-1",
    display: ":42",
    vncPid: 4242,
    vncPort: 5942,
    vncStartTimeTicks: 1,
    ttlMs: 30_000,
    heartbeatMs: 15,
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    projectDir: root,
    ...overrides,
  };
}

function fakeLease(handle: HumanTakeoverHandle, ttlMs = 30_000): { leaseId: string; expiresAt: string } {
  return { leaseId: handle.leaseId, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
}

function fakeViewer(overrides: Partial<OpenVncViewerResult> = {}): OpenVncViewerResult {
  return {
    opened: true,
    endpoint: "vnc://127.0.0.1:5942",
    viewer: "remote-viewer",
    exitCode: 0,
    signal: null,
    ...overrides,
  };
}

async function delayedResolve<T>(value: T, ms: number): Promise<T> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  return value;
}

async function createDesktop(): Promise<string> {
  const record = await createSession(
    { type: "desktop", projectDir: root, status: "running", desktop: { display: ":42" } },
    { PICKFORGE_HOME: path.join(root, "home") },
  );
  return record.id;
}

let savedDisplay: string | undefined;

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pickforge-lab-watch-control-"));
  process.env.PICKFORGE_HOME = path.join(root, "home");
  savedDisplay = process.env.DISPLAY;
  process.env.DISPLAY = ":0";
  startHumanTakeover.mockReset();
  endHumanTakeover.mockReset();
  renewHumanTakeover.mockReset();
  openVncViewer.mockReset();
  detectVncViewer.mockReset().mockReturnValue({ name: "remote-viewer", binary: "/usr/bin/remote-viewer" });
  enterPlainBrowser.mockReset().mockResolvedValue(false);
  restoreCdpBrowser.mockReset().mockResolvedValue(false);
  endHumanTakeover.mockResolvedValue({ reason: "return" } satisfies EndHumanTakeoverResult);
  renewHumanTakeover.mockImplementation(async (handle: HumanTakeoverHandle) => fakeLease(handle));
  watchdogKill = vi.fn();
  spawnWatchdog = vi.fn(() => ({ kill: watchdogKill }));
});

afterEach(async () => {
  delete process.env.PICKFORGE_HOME;
  if (savedDisplay === undefined) delete process.env.DISPLAY;
  else process.env.DISPLAY = savedDisplay;
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe("watch --control (mocked)", () => {
  it("rejects --control combined with waitForViewerExit: false before any side effect", async () => {
    const id = await createDesktop();
    await expect(
      watchDesktopSession({
        session: id,
        projectDir: root,
        control: true,
        waitForViewerExit: false,
        _spawnWatchdog: spawnWatchdog,
      }),
    ).rejects.toThrow(/requires waiting for the viewer to exit/);
    expect(startHumanTakeover).not.toHaveBeenCalled();
  });

  it("starts human takeover, spawns the watchdog, waits for the viewer, and ends with reason 'return'", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id });
    startHumanTakeover.mockResolvedValue(handle);
    openVncViewer.mockResolvedValue(fakeViewer());
    endHumanTakeover.mockResolvedValue({
      reason: "return",
      screenshotPath: "screenshots/abc.png",
    } satisfies EndHumanTakeoverResult);

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(startHumanTakeover).toHaveBeenCalledWith(id, {
      registryEnv: process.env,
      onLeaseAcquired: expect.any(Function),
      afterLease: expect.any(Function),
      beforeStaleRelease: expect.any(Function),
      rollbackAfterLease: expect.any(Function),
      onRollbackFailed: expect.any(Function),
    });
    expect(spawnWatchdog).toHaveBeenCalledWith(handle);
    expect(openVncViewer).toHaveBeenCalledWith({
      port: handle.vncPort,
      waitForExit: true,
      includeTunnelHint: false,
    });
    expect(endHumanTakeover).toHaveBeenCalledWith(handle, {
      registryEnv: process.env,
      reason: "return",
      beforeRelease: expect.any(Function),
      keepLeaseOnHookFailure: true,
    });
    // The watchdog is stopped once control returns cleanly — it must not
    // linger polling a lease that no longer exists.
    expect(watchdogKill).toHaveBeenCalledTimes(1);
    expect(result.data).toMatchObject({
      sessionId: id,
      leaseId: handle.leaseId,
      opened: true,
      controlReason: "return",
      resumeScreenshot: "screenshots/abc.png",
    });
    expect(result.lines?.join("\n")).toContain("returned (return)");
  });

  it("reports VNC as stopped on normal exit when read-only restart failed (#369)", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id });
    startHumanTakeover.mockResolvedValue(handle);
    openVncViewer.mockResolvedValue(fakeViewer());
    endHumanTakeover.mockResolvedValue({
      reason: "return",
      vncState: "stopped",
    } satisfies EndHumanTakeoverResult);

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(result.data?.vncState).toBe("stopped");
    expect(result.lines?.join("\n")).toContain("VNC is stopped");
    expect(result.lines?.join("\n")).not.toContain("VNC is read-only again");
  });

  it("ends with reason 'cancelled' when a SIGINT arrives while the viewer is open", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id, heartbeatMs: 10_000 });
    startHumanTakeover.mockResolvedValue(handle);
    // The watch opens the viewer after it installs its signal handlers, and
    // the viewer stays open until the SIGINT ends it.
    let closeViewer!: () => void;
    const viewerOpen = new Promise<void>((opened) => {
      openVncViewer.mockImplementation(() => {
        opened();
        return new Promise((resolve) => {
          closeViewer = () => resolve(fakeViewer({ signal: "SIGTERM" }));
        });
      });
    });
    endHumanTakeover.mockImplementation(async (_handle, opts) => ({
      reason: opts.reason,
    }));

    const pending = watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });
    await viewerOpen;
    process.emit("SIGINT");
    closeViewer();
    const result = await pending;

    expect(endHumanTakeover).toHaveBeenCalledWith(
      handle,
      expect.objectContaining({ reason: "cancelled" }),
    );
    expect(result.data?.controlReason).toBe("cancelled");
    expect(watchdogKill).toHaveBeenCalledTimes(1);
  });

  it("ends the takeover IMMEDIATELY on the first failed renewal, without waiting for the viewer", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id, heartbeatMs: 10 });
    startHumanTakeover.mockResolvedValue(handle);
    renewHumanTakeover.mockResolvedValue(undefined);
    const events: string[] = [];
    let viewerResolvedAt = Number.POSITIVE_INFINITY;
    openVncViewer.mockImplementation(async () => {
      const viewer = await delayedResolve(fakeViewer(), 100);
      viewerResolvedAt = Date.now();
      events.push("viewer-resolved");
      return viewer;
    });
    let endedAt = Number.POSITIVE_INFINITY;
    endHumanTakeover.mockImplementation(async (_handle, opts) => {
      endedAt = Date.now();
      events.push(`end:${String(opts.reason)}`);
      return { reason: opts.reason };
    });

    const started = Date.now();
    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(renewHumanTakeover).toHaveBeenCalled();
    // The end happened well before the (100ms-delayed) viewer resolved, and
    // close to the 10ms heartbeat — proving it did not wait for the viewer.
    expect(endedAt - started).toBeLessThan(60);
    expect(endedAt).toBeLessThan(viewerResolvedAt);
    expect(events[0]).toBe("end:timeout");
    expect(result.data?.controlReason).toBe("timeout");
    expect(result.lines?.join("\n")).toContain("could not be renewed");
    expect(watchdogKill).toHaveBeenCalledTimes(1);
  });

  it("force-ends via the hard deadline timer even if the heartbeat itself never fires", async () => {
    const id = await createDesktop();
    // A heartbeat interval far longer than the test window: the deadline
    // timer, not the heartbeat, must be what ends this takeover.
    const handle = fakeHandle({
      sessionId: id,
      heartbeatMs: 60_000,
      expiresAt: new Date(Date.now() + 30).toISOString(),
    });
    startHumanTakeover.mockResolvedValue(handle);
    openVncViewer.mockImplementation(() => delayedResolve(fakeViewer(), 200));
    endHumanTakeover.mockImplementation(async (_handle, opts) => ({ reason: opts.reason }));

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(renewHumanTakeover).not.toHaveBeenCalled();
    expect(endHumanTakeover).toHaveBeenCalledWith(
      handle,
      expect.objectContaining({ reason: "timeout" }),
    );
    expect(result.data?.controlReason).toBe("timeout");
  });

  it("reschedules the deadline timer to the freshly renewed expiresAt", async () => {
    const id = await createDesktop();
    // TTL of 40ms with a 10ms heartbeat: if the deadline timer were only ever
    // scheduled against the *original* expiresAt (never rescheduled), it
    // would still fire around 40ms even though renewals keep succeeding —
    // this proves the reschedule keeps the backstop from firing early.
    const handle = fakeHandle({
      sessionId: id,
      heartbeatMs: 10,
      ttlMs: 40,
      expiresAt: new Date(Date.now() + 40).toISOString(),
    });
    startHumanTakeover.mockResolvedValue(handle);
    renewHumanTakeover.mockImplementation(async () => fakeLease(handle, 40));
    openVncViewer.mockImplementation(() => delayedResolve(fakeViewer(), 90));
    endHumanTakeover.mockImplementation(async (_handle, opts) => ({ reason: opts.reason }));

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(result.data?.controlReason).toBe("return");
    expect(endHumanTakeover).toHaveBeenCalledWith(
      handle,
      expect.objectContaining({ reason: "return" }),
    );
  }, 10_000);

  it("ends control immediately and reports guidance when no viewer can be opened", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id });
    startHumanTakeover.mockResolvedValue(handle);
    openVncViewer.mockResolvedValue(
      fakeViewer({
        opened: false,
        viewer: undefined,
        exitCode: undefined,
        signal: undefined,
        guidance: "No graphical host session is available.",
      }),
    );
    endHumanTakeover.mockResolvedValue({
      reason: "return",
      vncStopped: true,
    } satisfies EndHumanTakeoverResult);

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(endHumanTakeover).toHaveBeenCalledWith(handle, {
      registryEnv: process.env,
      reason: "return",
      restoreReadOnlyVnc: false,
      beforeRelease: expect.any(Function),
      keepLeaseOnHookFailure: true,
    });
    expect(result.errors?.join("\n")).toContain("No writable VNC viewer could be opened");
    expect(result.errors?.join("\n")).toContain("The VNC server started for this attempt was stopped.");
    expect(result.errors?.join("\n")).toContain("No graphical host session is available.");
  });

  it("cleans up without restarting VNC and reports errors when the VNC viewer fails to spawn (#369)", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id });
    startHumanTakeover.mockResolvedValue(handle);
    openVncViewer.mockRejectedValue(new Error("spawn /usr/bin/remote-viewer EACCES"));
    endHumanTakeover.mockResolvedValue({
      reason: "return",
      vncStopped: true,
    } satisfies EndHumanTakeoverResult);

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(endHumanTakeover).toHaveBeenCalledWith(handle, {
      registryEnv: process.env,
      reason: "return",
      restoreReadOnlyVnc: false,
      beforeRelease: expect.any(Function),
      keepLeaseOnHookFailure: true,
    });
    expect(watchdogKill).toHaveBeenCalledTimes(1);
    expect(result.data).toMatchObject({ opened: false, vncStopped: true });
    const message = result.errors?.join("\n") ?? "";
    expect(message).toContain("VNC viewer failed to launch");
    expect(message).toContain("EACCES");
    expect(message).toContain("The VNC server started for this attempt was stopped.");
  });

  it("treats a nonzero VNC viewer exit as a failure and reports VNC state (#369)", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id });
    startHumanTakeover.mockResolvedValue(handle);
    openVncViewer.mockResolvedValue(fakeViewer({ exitCode: 1, signal: null }));
    endHumanTakeover.mockResolvedValue({
      reason: "return",
      vncStopped: true,
    } satisfies EndHumanTakeoverResult);

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(endHumanTakeover).toHaveBeenCalledWith(handle, {
      registryEnv: process.env,
      reason: "return",
      restoreReadOnlyVnc: false,
      beforeRelease: expect.any(Function),
      keepLeaseOnHookFailure: true,
    });
    const message = result.errors?.join("\n") ?? "";
    expect(message).toContain("remote-viewer exited with code 1");
    expect(message).toContain("The VNC server started for this attempt was stopped.");
  });

  it("keeps an existing read-only VNC server when the VNC viewer fails (#369)", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id, hadReadOnlyVnc: true });
    startHumanTakeover.mockResolvedValue(handle);
    openVncViewer.mockResolvedValue(fakeViewer({ exitCode: 2, signal: null }));
    endHumanTakeover.mockResolvedValue({
      reason: "return",
      vncState: "read-only",
    } satisfies EndHumanTakeoverResult);

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(endHumanTakeover).toHaveBeenCalledWith(handle, {
      registryEnv: process.env,
      reason: "return",
      beforeRelease: expect.any(Function),
      keepLeaseOnHookFailure: true,
    });
    const message = result.errors?.join("\n") ?? "";
    expect(message).toContain("remote-viewer exited with code 2");
    expect(message).toContain("The existing read-only VNC server remains running");
  });

  it("reports when a previous read-only VNC server could not be restarted after viewer failure (#369)", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id, hadReadOnlyVnc: true });
    startHumanTakeover.mockResolvedValue(handle);
    openVncViewer.mockResolvedValue(fakeViewer({ exitCode: 2, signal: null }));
    endHumanTakeover.mockResolvedValue({
      reason: "return",
      vncState: "stopped",
    } satisfies EndHumanTakeoverResult);

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    const message = result.errors?.join("\n") ?? "";
    expect(message).toContain("previous read-only VNC server could not be restarted");
    expect(message).not.toContain("remains running");
  });

  it("keeps the crash-recovery watchdog alive when teardown fails to stop writable VNC (#369)", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id });
    startHumanTakeover.mockResolvedValue(handle);
    openVncViewer.mockResolvedValue(fakeViewer({ exitCode: 1, signal: null }));
    endHumanTakeover.mockRejectedValue(new Error("failed to stop writable x11vnc"));

    await expect(
      watchDesktopSession({
        session: id,
        projectDir: root,
        control: true,
        _spawnWatchdog: spawnWatchdog,
      }),
    ).rejects.toThrow(/failed to stop writable x11vnc/);

    expect(watchdogKill).not.toHaveBeenCalled();
  });

  it("passes restoreReadOnlyVnc: false to timeout teardown when no VNC existed before (#369)", async () => {
    const id = await createDesktop();
    const handle = fakeHandle({ sessionId: id, heartbeatMs: 10, hadReadOnlyVnc: false });
    startHumanTakeover.mockResolvedValue(handle);
    renewHumanTakeover.mockResolvedValue(undefined);
    openVncViewer.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      throw new Error("spawn EACCES");
    });
    endHumanTakeover.mockResolvedValue({
      reason: "timeout",
      vncStopped: true,
      vncState: "stopped",
    } satisfies EndHumanTakeoverResult);

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(endHumanTakeover).toHaveBeenCalledWith(handle, {
      registryEnv: process.env,
      reason: "timeout",
      restoreReadOnlyVnc: false,
      beforeRelease: expect.any(Function),
      keepLeaseOnHookFailure: true,
    });
    expect(result.errors?.join("\n")).toContain("The VNC server started for this attempt was stopped.");
  });

  it("refuses --control before starting VNC when no VNC client is installed and omits any SSH tunnel hint (#369)", async () => {
    const id = await createDesktop();
    detectVncViewer.mockReturnValue(null);

    const result = await watchDesktopSession({
      session: id,
      projectDir: root,
      control: true,
      _spawnWatchdog: spawnWatchdog,
    });

    expect(startHumanTakeover).not.toHaveBeenCalled();
    expect(openVncViewer).not.toHaveBeenCalled();
    const message = result.errors?.join("\n") ?? "";
    expect(message).toContain("No supported VNC client was found on PATH");
    expect(message).toContain("remote-viewer");
    expect(message).toContain("vncviewer");
    expect(message).not.toContain("ssh -N -L");
  });

  describe("browser handoff (#380)", () => {
    function runHooks(): string[] {
      const order: string[] = [];
      startHumanTakeover.mockImplementation(async (sessionId: string, opts: { afterLease(lease: unknown): Promise<unknown> }) => {
        order.push("acquire");
        await opts.afterLease({ sessionId, leaseId: "lease-1" });
        order.push("input");
        return fakeHandle({ sessionId });
      });
      endHumanTakeover.mockImplementation(async (handle: HumanTakeoverHandle, opts: { reason: string; beforeRelease(h: HumanTakeoverHandle): Promise<unknown> }) => {
        await opts.beforeRelease(handle);
        order.push("release");
        return { reason: opts.reason };
      });
      enterPlainBrowser.mockImplementation(async () => { order.push("plain"); return true; });
      restoreCdpBrowser.mockImplementation(async () => { order.push("cdp"); return true; });
      return order;
    }

    it("opens plain Chrome after the lease and restores CDP before release", async () => {
      const id = await createDesktop();
      const order = runHooks();
      openVncViewer.mockResolvedValue(fakeViewer());
      const result = await watchDesktopSession({ session: id, projectDir: root, control: true, _spawnWatchdog: spawnWatchdog });
      expect(order).toEqual(["acquire", "plain", "input", "cdp", "release"]);
      expect(enterPlainBrowser).toHaveBeenCalledWith(id, process.env);
      expect(restoreCdpBrowser).toHaveBeenCalledWith(id, process.env);
      expect(result.errors).toBeUndefined();
    });

    it("reports a failed restore and preserves the lease and watchdog for retry (#369)", async () => {
      const id = await createDesktop();
      const order = runHooks();
      restoreCdpBrowser.mockRejectedValue(new Error("supervisor gone"));
      openVncViewer.mockResolvedValue(fakeViewer());
      const result = await watchDesktopSession({ session: id, projectDir: root, control: true, _spawnWatchdog: spawnWatchdog });
      expect(order).not.toContain("release");
      expect(result.errors).toEqual([expect.stringContaining("could not reopen under DevTools: supervisor gone")]);
      expect(watchdogKill).not.toHaveBeenCalled();
    });
  });
});
