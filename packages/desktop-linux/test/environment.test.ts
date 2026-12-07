import { describe, expect, it } from "vitest";
import {
  createIsolatedDesktopEnvironment,
} from "../src/environment.js";

describe("createIsolatedDesktopEnvironment", () => {
  it("poisons the Wayland display, removes other Wayland variables, and sets X11", () => {
    const source = {
      PATH: "/custom/bin",
      KEEP_ME: "unchanged",
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-1",
      WAYLAND_SOCKET: "42",
      WAYLAND_DEBUG: "client",
      ELECTRON_OZONE_PLATFORM_HINT: "wayland",
      GDK_BACKEND: "wayland",
      GLFW_PLATFORM: "wayland",
      QT_QPA_PLATFORM: "wayland",
      SDL_VIDEODRIVER: "wayland",
      WINIT_UNIX_BACKEND: "wayland",
      XDG_SESSION_TYPE: "wayland",
    };

    const result = createIsolatedDesktopEnvironment(":90", source);

    expect(result).toMatchObject({
      PATH: "/custom/bin",
      KEEP_ME: "unchanged",
      DISPLAY: ":90",
      WAYLAND_DISPLAY: "pickforge-no-wayland",
      ELECTRON_OZONE_PLATFORM_HINT: "x11",
      GDK_BACKEND: "x11",
      GLFW_PLATFORM: "x11",
      QT_QPA_PLATFORM: "xcb",
      SDL_VIDEODRIVER: "x11",
      WINIT_UNIX_BACKEND: "x11",
      XDG_SESSION_TYPE: "x11",
      NO_AT_BRIDGE: "1",
      GTK_A11Y: "none",
    });
    expect(Object.keys(result).filter((name) => name.startsWith("WAYLAND_"))).toEqual([
      "WAYLAND_DISPLAY",
    ]);
    expect(source).toMatchObject({
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-1",
      WAYLAND_SOCKET: "42",
      WAYLAND_DEBUG: "client",
      GDK_BACKEND: "wayland",
    });
  });

  it("strips Node and Bun code-injection variables so nothing runs inside the supervisor", () => {
    const result = createIsolatedDesktopEnvironment(":93", {
      PATH: "/usr/bin",
      NODE_OPTIONS: "--require /tmp/evil.cjs",
      NODE_PATH: "/tmp/evil-modules",
      NODE_REPL_EXTERNAL_MODULE: "/tmp/evil.cjs",
      BUN_OPTIONS: "--preload /tmp/evil.ts",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
    });

    expect(result.NODE_OPTIONS).toBeUndefined();
    expect(result.NODE_PATH).toBeUndefined();
    expect(result.NODE_REPL_EXTERNAL_MODULE).toBeUndefined();
    expect(result.BUN_OPTIONS).toBeUndefined();
    // Only code-injection variables go; harmless runtime settings stay.
    expect(result.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/extra.pem");
    expect(result.PATH).toBe("/usr/bin");
  });
});
