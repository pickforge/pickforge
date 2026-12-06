import { describe, expect, it } from "vitest";
import { buildXvfbArgs, parseDisplayNumber } from "../src/display.js";
import { buildVncArgs, buildVncEnv } from "../src/vnc.js";
import { buildScreenshotCommand } from "../src/screenshot.js";
import {
  buildClickArgs,
  buildDoubleClickArgs,
  buildDragArgs,
  buildScrollArgs,
  buildTypeArgs,
} from "../src/input.js";

const INJECTION_STRINGS = ["; rm -rf /", "$(reboot)", "`reboot`", "a && b | c"];

describe("buildXvfbArgs", () => {
  it("builds args with defaults", () => {
    expect(buildXvfbArgs({ display: ":90" })).toEqual([
      ":90",
      "-screen",
      "0",
      "1280x800x24",
      "-nolisten",
      "tcp",
      "-noreset",
    ]);
  });

  it("rejects non-positive geometry", () => {
    expect(() => buildXvfbArgs({ display: ":90", width: 0 })).toThrow(/width/i);
    expect(() => buildXvfbArgs({ display: ":90", height: -1 })).toThrow(
      /height/i,
    );
    expect(() => buildXvfbArgs({ display: ":90", depth: 1.5 })).toThrow(
      /depth/i,
    );
  });
});

describe("parseDisplayNumber", () => {
  it("rejects malformed displays", () => {
    for (const bad of ["", ":", "92", ":92.0", ":92 ", "localhost:1", ...INJECTION_STRINGS]) {
      expect(() => parseDisplayNumber(bad)).toThrow(/display/i);
    }
  });
});

describe("buildVncArgs", () => {
  it("builds x11vnc args bound to loopback, view-only, by default", () => {
    const args = buildVncArgs({ display: ":92", port: 5992 });
    expect(args).toEqual([
      "-display",
      ":92",
      "-rfbport",
      "5992",
      "-localhost",
      "-forever",
      "-shared",
      "-nopw",
      "-nosel",
      "-viewonly",
      "-nocursorshape",
      "-quiet",
    ]);
    expect(args).toContain("-localhost");
    expect(args).toContain("-viewonly");
    expect(args).not.toContain("-nocursorpos");
  });

  it("omits view-only mode for an explicit writable control session", () => {
    const args = buildVncArgs({
      display: ":92",
      port: 5992,
      viewOnly: false,
    });
    expect(args).toContain("-localhost");
    expect(args.filter((argument) => argument === "-nosel")).toHaveLength(1);
    expect(args).not.toContain("-viewonly");
    expect(args).not.toContain("-nocursorshape");
  });

  it("rejects invalid ports", () => {
    expect(() => buildVncArgs({ display: ":92", port: 0 })).toThrow(/port/i);
    expect(() => buildVncArgs({ display: ":92", port: 65536 })).toThrow(
      /port/i,
    );
    expect(() => buildVncArgs({ display: ":92", port: 1.5 })).toThrow(/port/i);
  });
});

describe("buildVncEnv", () => {
  it("isolates x11vnc from the host Wayland session", () => {
    const env = buildVncEnv(":92", {
      PATH: "/test/bin",
      WAYLAND_DISPLAY: "wayland-1",
      WAYLAND_SOCKET: "42",
      XDG_SESSION_TYPE: "wayland",
    });

    expect(env.DISPLAY).toBe(":92");
    expect(env).not.toHaveProperty("WAYLAND_DISPLAY");
    expect(env).not.toHaveProperty("WAYLAND_SOCKET");
    expect(env.XDG_SESSION_TYPE).toBe("x11");
    expect(env.PATH).toBe("/test/bin");
  });
});

describe("buildScreenshotCommand", () => {
  it("builds the maim command, which targets the display via the DISPLAY env", () => {
    expect(buildScreenshotCommand("maim", ":92", "/tmp/out.png")).toEqual([
      {
        cmd: "maim",
        args: ["/tmp/out.png"],
        requiresDisplayEnv: true,
      },
    ]);
  });

  it("builds the import command", () => {
    expect(buildScreenshotCommand("import", ":92", "/tmp/out.png")).toEqual([
      {
        cmd: "import",
        args: ["-silent", "-display", ":92", "-window", "root", "/tmp/out.png"],
      },
    ]);
  });

  it("builds the xwd pipeline as discrete steps", () => {
    expect(buildScreenshotCommand("xwd", ":92", "/tmp/out.png")).toEqual([
      {
        cmd: "xwd",
        args: ["-root", "-silent", "-display", ":92", "-out", "/tmp/out.png.xwd"],
      },
      {
        cmd: "convert",
        args: ["xwd:/tmp/out.png.xwd", "png:/tmp/out.png"],
      },
    ]);
  });

  it("builds the scrot command, which targets the display via the DISPLAY env", () => {
    expect(buildScreenshotCommand("scrot", ":92", "/tmp/out.png")).toEqual([
      {
        cmd: "scrot",
        args: ["--overwrite", "/tmp/out.png"],
        requiresDisplayEnv: true,
      },
    ]);
  });
});

describe("buildClickArgs", () => {
  it("builds a left click by default", () => {
    expect(buildClickArgs({ x: 10, y: 20 })).toEqual([
      "mousemove",
      "10",
      "20",
      "click",
      "1",
    ]);
  });
});

describe("buildScrollArgs", () => {
  it("scrolls down with button 5, one step per delta", () => {
    expect(buildScrollArgs({ deltaX: 0, deltaY: 1 })).toEqual(["click", "5"]);
    expect(buildScrollArgs({ deltaX: 0, deltaY: 3 })).toEqual([
      "click",
      "--repeat",
      "3",
      "--delay",
      "25",
      "5",
    ]);
  });

  it("scrolls up with button 4", () => {
    expect(buildScrollArgs({ deltaX: 0, deltaY: -1 })).toEqual(["click", "4"]);
    expect(buildScrollArgs({ deltaX: 0, deltaY: -2 })).toEqual([
      "click",
      "--repeat",
      "2",
      "--delay",
      "25",
      "4",
    ]);
  });

  it("scrolls right with button 7 and left with button 6", () => {
    expect(buildScrollArgs({ deltaX: 1, deltaY: 0 })).toEqual(["click", "7"]);
    expect(buildScrollArgs({ deltaX: -1, deltaY: 0 })).toEqual(["click", "6"]);
  });
});

describe("buildDragArgs", () => {
  it("builds press, timed move, and release with defaults", () => {
    expect(
      buildDragArgs({ fromX: 10, fromY: 20, toX: 110, toY: 120 }),
    ).toEqual([
      "mousemove",
      "10",
      "20",
      "mousedown",
      "1",
      "sleep",
      "0.15",
      "mousemove",
      "110",
      "120",
      "sleep",
      "0.15",
      "mouseup",
      "1",
    ]);
  });
});

describe("buildDoubleClickArgs", () => {
  it("builds a repeated click with the default interval", () => {
    expect(buildDoubleClickArgs({ x: 30, y: 40 })).toEqual([
      "mousemove",
      "30",
      "40",
      "click",
      "--repeat",
      "2",
      "--delay",
      "100",
      "1",
    ]);
  });
});

describe("buildTypeArgs", () => {
  it("passes text as a single argv element after --", () => {
    expect(buildTypeArgs("hello world")).toEqual([
      "type",
      "--delay",
      "50",
      "--",
      "hello world",
    ]);
  });
});
