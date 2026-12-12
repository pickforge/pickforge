import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyHyprlandWindowMode,
  detectHyprland,
  installViewerRule,
  moveHyprlandViewerWindow,
  runHyprctl,
  type HyprlandContext,
} from "../src/viewer/hyprland.js";
import { hyprlandSocketPath, tryHyprlandIpc } from "../src/viewer/hyprland-ipc.js";
import { createViewerFakes, monitor } from "./viewer-fakes.js";
import type { ViewerLaunchRecord } from "@pickforge/lab-desktop-linux";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startFakeHyprlandSocket(
  handler: (request: string) => string,
): Promise<{ ctx: HyprlandContext; received: string[]; runtimeDir: string }> {
  const xdgRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-hypr-ipc-"));
  const instance = "ipc_test_1";
  const sockPath = hyprlandSocketPath({ xdgRuntimeDir, instance });
  fs.mkdirSync(path.dirname(sockPath), { recursive: true });
  const received: string[] = [];
  const server = net.createServer((socket) => {
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    // Wait for client FIN (half-close), mirroring Hyprland's chunked reader.
    socket.on("end", () => {
      received.push(data);
      socket.end(handler(data));
    });
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(xdgRuntimeDir, { recursive: true, force: true });
  });
  // Point hyprctl to a non-existent binary to prove direct IPC never spawns hyprctl.
  const ctx: HyprlandContext = {
    hyprctl: path.join(xdgRuntimeDir, "must-not-be-spawned-hyprctl"),
    instance,
    xdgRuntimeDir,
    provider: "hyprlang",
  };
  return { ctx, received, runtimeDir: xdgRuntimeDir };
}

function makeLaunch(ctx: HyprlandContext): ViewerLaunchRecord {
  return {
    launchId: "00112233445566778899aabbccddeeff",
    sessionId: "desk-123456",
    createdAt: "2026-12-12T00:00:00.000Z",
    browser: { kind: "chromium", binary: "/usr/bin/chromium" },
    pid: 4242,
    startTicks: 1,
    profileDir: "/tmp/profile",
    thumbnail: { width: 384, height: 240 },
    expanded: { width: 1280, height: 800 },
    hyprland: {
      ...ctx,
      ruleName: "pickforge-viewer-00112233445566778899aabbccddeeff",
      classPattern: "^pickforge-viewer-00112233445566778899aabbccddeeff$",
    },
  };
}

const CLIENT = {
  address: "0xabc123",
  class: "pickforge-viewer-00112233445566778899aabbccddeeff",
  pid: 4242,
  floating: true,
  monitor: 0,
};

describe("Hyprland direct Unix IPC socket", () => {
  it("batches hyprlang rule installs and keeps resize/move sequential so a refused resize skips move", async () => {
    let refuseResize = false;
    let mon = { ...monitor(), reserved: [0, 32, 0, 0] as [number, number, number, number] };
    const { ctx, received } = await startFakeHyprlandSocket((req) => {
      if (req === "j/monitors") return JSON.stringify([mon]);
      if (req === "j/clients") return JSON.stringify([CLIENT]);
      if (req.startsWith("[[BATCH]]")) {
        const count = req.slice("[[BATCH]]".length).split(";").length;
        return Array.from({ length: count }, () => "ok").join("\n");
      }
      if (refuseResize && req.startsWith("dispatch resizewindowpixel")) {
        return "Window not found";
      }
      return "ok";
    });

    const installed = await installViewerRule(
      ctx,
      "pickforge-viewer-00112233445566778899aabbccddeeff",
      "^pickforge-viewer-00112233445566778899aabbccddeeff$",
      { width: 384, height: 240 },
    );
    expect(installed).toBe(true);
    // 1 j/monitors + 1 batched launch rule + 1 batched opacity rule (instead of 13 subprocesses).
    expect(received).toHaveLength(3);
    expect(received[0]).toBe("j/monitors");
    expect(received[1]).toMatch(/^\[\[BATCH\]\]keyword /);
    expect(received[2]).toMatch(/^\[\[BATCH\]\]keyword /);

    const launch = makeLaunch(ctx);

    // Refused resize over the socket must NOT send movewindowpixel.
    refuseResize = true;
    received.length = 0;
    expect(await applyHyprlandWindowMode(launch, "expanded")).toBe(false);
    expect(received.some((r) => r.startsWith("dispatch resizewindowpixel"))).toBe(true);
    expect(received.some((r) => r.startsWith("dispatch movewindowpixel"))).toBe(false);

    // Successful placement sends resize, move, and alterzorder sequentially over IPC.
    refuseResize = false;
    received.length = 0;
    expect(await applyHyprlandWindowMode(launch, "expanded")).toBe(true);
    expect(received.some((r) => r.startsWith("dispatch resizewindowpixel"))).toBe(true);
    expect(received.some((r) => r.startsWith("dispatch movewindowpixel"))).toBe(true);

    // Same-monitor work-area change (e.g. bar/scale change keeping id=0) takes effect immediately.
    mon = { ...mon, reserved: [0, 80, 0, 0] };
    let seenAreaY = -1;
    expect(
      await moveHyprlandViewerWindow(launch, (area) => {
        seenAreaY = area.y;
        return { x: 100, y: area.y + 10 };
      }),
    ).toBe(true);
    expect(seenAreaY).toBe(80);
  });

  it("half-closes the write side so an exact 1,023-byte payload never stalls Hyprland's chunk reader", async () => {
    const { ctx, received } = await startFakeHyprlandSocket(() => "ok");
    const prefix = "eval ";
    const body = "a".repeat(1023 - prefix.length);
    expect(Buffer.byteLength(prefix + body, "utf8")).toBe(1023);

    const reply = await tryHyprlandIpc(ctx, ["eval", body], 2_000, 64 * 1024);
    expect(reply).toBe("ok");
    expect(received).toEqual([prefix + body]);
  });

  it("honors explicit subprocess transport even when a live Hyprland socket is listening", async () => {
    const { ctx, received, runtimeDir } = await startFakeHyprlandSocket(() => {
      throw new Error("socket should not be contacted when transport=subprocess");
    });
    const fakes = createViewerFakes(runtimeDir);
    const hyprctl = fakes.installHyprctl();
    fakes.setState({ status: { configProvider: "hyprlang" }, monitors: [monitor()] });

    const subCtx: HyprlandContext = { ...ctx, hyprctl, transport: "subprocess" };
    const monitorsOut = await runHyprctl(subCtx, ["-j", "monitors"]);
    expect(JSON.parse(monitorsOut)).toHaveLength(1);
    const installed = await installViewerRule(
      subCtx,
      "pickforge-viewer-00112233445566778899aabbccddeeff",
      "^pickforge-viewer-00112233445566778899aabbccddeeff$",
      { width: 384, height: 240 },
    );
    expect(installed).toBe(true);
    expect(received).toHaveLength(0);
    expect(fakes.calls().filter((entry) => entry.tool === "hyprctl").length).toBeGreaterThan(2);
  });

  it("auto-selects and preserves subprocess transport during detectHyprland when a script shim is injected alongside a live socket", async () => {
    const { ctx, received, runtimeDir } = await startFakeHyprlandSocket(() => {
      throw new Error("live socket must not bypass an injected hyprctl shim");
    });
    const fakes = createViewerFakes(runtimeDir);
    fakes.installHyprctl();
    fakes.setState({ status: { configProvider: "hyprlang" }, monitors: [monitor()] });

    const detected = await detectHyprland({
      PATH: fakes.binDir,
      HYPRLAND_INSTANCE_SIGNATURE: ctx.instance,
      XDG_RUNTIME_DIR: ctx.xdgRuntimeDir,
    });
    expect(detected?.transport).toBe("subprocess");
    expect(detected?.provider).toBe("hyprlang");
    expect(
      await installViewerRule(
        detected!,
        "pickforge-viewer-00112233445566778899aabbccddeeff",
        "^pickforge-viewer-00112233445566778899aabbccddeeff$",
        { width: 384, height: 240 },
      ),
    ).toBe(true);
    expect(received).toHaveLength(0);
    expect(fakes.calls().filter((entry) => entry.tool === "hyprctl").length).toBeGreaterThan(2);
  });

  it("falls back to sequential direct IPC when a monitor name has unbalanced brackets", async () => {
    const bracketMonitor = { ...monitor(), name: "virtual[1" };
    const { ctx, received } = await startFakeHyprlandSocket((req) => {
      if (req === "j/monitors") return JSON.stringify([bracketMonitor]);
      if (req.startsWith("[[BATCH]]")) {
        const count = req.slice("[[BATCH]]".length).split(";").length;
        return Array.from({ length: count }, () => "ok").join("\n");
      }
      return "ok";
    });

    const installed = await installViewerRule(
      ctx,
      "pickforge-viewer-00112233445566778899aabbccddeeff",
      "^pickforge-viewer-00112233445566778899aabbccddeeff$",
      { width: 384, height: 240 },
    );
    expect(installed).toBe(true);
    // Launch rule has "monitor virtual[1" -> must run sequentially over IPC, NOT [[BATCH]].
    expect(received.some((r) => r.startsWith("[[BATCH]]") && r.includes("virtual[1"))).toBe(false);
    expect(received.some((r) => r.startsWith("keyword ") && r.includes("virtual[1"))).toBe(true);
  });
});
