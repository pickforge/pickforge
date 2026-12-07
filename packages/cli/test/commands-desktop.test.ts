import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isProcessGroupAlive, readActions, listRuns } from "@pickforge/lab-core";
import { cliSpawnTimeout } from "./spawn-timeout.js";
import { encodePng } from "../../desktop-linux/test/png-fixture.js";
import {
  MINI_PNG,
  PLANTED_TOKEN,
  PNG_MAGIC,
  makeEnv,
  makeProjectDir,
  parseJson,
  runCli,
  stopTestProcessGroup,
  tmpDir,
  waitFor,
  writeDesktopSessionRecord,
  writeScript,
} from "./commands-harness.js";

describe("pickforge-lab desktop", () => {
  it("prints an eval-ready isolated environment in text and JSON", async () => {
    const projectDir = makeProjectDir();
    const env = makeEnv({
      extra: {
        WAYLAND_DISPLAY: "wayland-0",
        WAYLAND_SOCKET: "42",
        WAYLAND_DEBUG: "client",
        ELECTRON_OZONE_PLATFORM_HINT: "wayland",
        GLFW_PLATFORM: "wayland",
        SECRET_TOKEN: "do-not-print",
        AT_SPI_BUS_ADDRESS: "unix:path=/run/user/1000/at-spi/bus_0",
        GTK_A11Y: "atspi",
        NO_AT_BRIDGE: "0",
      },
    });
    const id = writeDesktopSessionRecord(env, projectDir, ":98");

    const json = await runCli(
      ["desktop", "env", "--session", id, "--json"],
      env,
      projectDir,
    );
    expect(json.code).toBe(0);
    const report = parseJson(json);
    expect(report.unset).toEqual([
      "BUN_OPTIONS",
      "DBUS_SESSION_BUS_PID",
      "DBUS_SESSION_BUS_WINDOWID",
      "DBUS_STARTER_ADDRESS",
      "DBUS_STARTER_BUS_TYPE",
      "NODE_OPTIONS",
      "NODE_PATH",
      "NODE_REPL_EXTERNAL_MODULE",
      "WAYLAND_DEBUG",
      "WAYLAND_SOCKET",
    ]);
    const runtimeDir = path.join(
      env.PICKFORGE_HOME,
      "sessions",
      id,
      "runtime",
    );
    expect(report.exports).toEqual({
      DISPLAY: ":98",
      HOME: path.join(runtimeDir, "home"),
      XDG_CONFIG_HOME: path.join(runtimeDir, "home", "config"),
      XDG_DATA_HOME: path.join(runtimeDir, "home", "data"),
      XDG_CACHE_HOME: path.join(runtimeDir, "home", "cache"),
      XDG_STATE_HOME: path.join(runtimeDir, "home", "state"),
      XDG_RUNTIME_DIR: runtimeDir,
      AT_SPI_BUS_ADDRESS: `unix:path=${path.join(runtimeDir, "at-spi-bus")}`,
      GTK_A11Y: "none",
      NO_AT_BRIDGE: "1",
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(runtimeDir, "bus")}`,
      DBUS_SYSTEM_BUS_ADDRESS: `unix:path=${path.join(
        runtimeDir,
        "system_bus_socket",
      )}`,
      WAYLAND_DISPLAY: "pickforge-no-wayland",
      ELECTRON_OZONE_PLATFORM_HINT: "x11",
      GDK_BACKEND: "x11",
      GLFW_PLATFORM: "x11",
      QT_QPA_PLATFORM: "xcb",
      SDL_VIDEODRIVER: "x11",
      WINIT_UNIX_BACKEND: "x11",
      XDG_SESSION_TYPE: "x11",
    });
    expect(report.homePolicy).toBe("private");
    expect(report.script).not.toContain("unset 'AT_SPI_BUS_ADDRESS'");
    expect(report.script).not.toContain("do-not-print");

    const text = await runCli(
      ["desktop", "env", "--session", id],
      env,
      projectDir,
    );
    expect(text.code).toBe(0);
    expect(text.stderr).toBe("");
    expect(text.stdout.trim()).toBe(report.script);

    const evaluated = spawnSync(
      "/bin/sh",
      [
        "-c",
        'eval "$1"; printf "%s\\n" "$DISPLAY" "${WAYLAND_DISPLAY-unset}" "$ELECTRON_OZONE_PLATFORM_HINT" "$GDK_BACKEND" "$GLFW_PLATFORM" "$QT_QPA_PLATFORM"',
        "sh",
        text.stdout,
      ],
      { env, encoding: "utf8" },
    );
    expect(evaluated.status).toBe(0);
    expect(evaluated.stdout).toBe(
      ":98\npickforge-no-wayland\nx11\nx11\nx11\nxcb\n",
    );
  }, cliSpawnTimeout(2));

  it("executes argv in the isolated environment and reports its process group", async () => {
    const projectDir = makeProjectDir();
    const capture = path.join(tmpDir, "exec-environment.txt");
    const command = path.join(tmpDir, "capture-exec");
    const searchMarker = path.join(tmpDir, "xdotool-searched");
    const env = makeEnv({
      bins: {
        xdotool:
          'case "$1" in\n  search)\n' +
          `    if [ -f "${searchMarker}" ]; then echo 4242; else : > "${searchMarker}"; exit 1; fi ;;\n` +
          "  getwindowname) echo pickforge-fake-window ;;\nesac",
      },
      extra: {
        WAYLAND_DISPLAY: "wayland-0",
        WAYLAND_SOCKET: "42",
      },
    });
    const id = writeDesktopSessionRecord(env, projectDir, ":97");
    writeScript(
      command,
      "printf 'DISPLAY=%s\\nWAYLAND_DISPLAY=%s\\nWAYLAND_SOCKET=%s\\nELECTRON_OZONE_PLATFORM_HINT=%s\\nGDK_BACKEND=%s\\nGLFW_PLATFORM=%s\\nQT_QPA_PLATFORM=%s\\nSDL_VIDEODRIVER=%s\\nWINIT_UNIX_BACKEND=%s\\nXDG_SESSION_TYPE=%s\\n' " +
        '"$DISPLAY" "${WAYLAND_DISPLAY-unset}" "${WAYLAND_SOCKET-unset}" "$ELECTRON_OZONE_PLATFORM_HINT" "$GDK_BACKEND" "$GLFW_PLATFORM" "$QT_QPA_PLATFORM" "$SDL_VIDEODRIVER" "$WINIT_UNIX_BACKEND" "$XDG_SESSION_TYPE" ' +
        `> "${capture}"\n` +
        `printf 'HOME=%s\\n' "$HOME" >> "${capture}"\n` +
        `printf 'ARG=%s\\n' "$@" >> "${capture}"\n` +
        "exec /bin/sleep 30",
    );

    const result = await runCli(
      [
        "desktop",
        "exec",
        "--session",
        id,
        "--window-timeout",
        "1000",
        "--json",
        "--",
        command,
        "hello world",
        "$(not-expanded)",
      ],
      env,
      projectDir,
    );
    const report = parseJson(result);
    try {
      expect(result.code).toBe(0);
      expect(report.processGroupId).toBe(report.pid);
      expect(report.windowCount).toBe(1);
      expect(report.windows).toEqual([
        { id: "4242", name: "pickforge-fake-window" },
      ]);
      expect(fs.readFileSync(capture, "utf8")).toBe(
        "DISPLAY=:97\n" +
          "WAYLAND_DISPLAY=pickforge-no-wayland\nWAYLAND_SOCKET=unset\n" +
          "ELECTRON_OZONE_PLATFORM_HINT=x11\nGDK_BACKEND=x11\n" +
          "GLFW_PLATFORM=x11\nQT_QPA_PLATFORM=xcb\n" +
          "SDL_VIDEODRIVER=x11\nWINIT_UNIX_BACKEND=x11\n" +
          "XDG_SESSION_TYPE=x11\n" +
          `HOME=${path.join(env.PICKFORGE_HOME, "sessions", id, "runtime", "home")}\n` +
          "ARG=hello world\nARG=$(not-expanded)\n",
      );
    } finally {
      if (typeof report.pid === "number") stopTestProcessGroup(report.pid);
    }
  });

  it("reports a possible real-desktop escape when exec finds no window", async () => {
    const projectDir = makeProjectDir();
    const pidFile = path.join(tmpDir, "windowless.pid");
    const command = path.join(tmpDir, "windowless-command");
    const env = makeEnv({ bins: { xdotool: "exit 1" } });
    const id = writeDesktopSessionRecord(env, projectDir, ":96");
    writeScript(command, `echo $$ > "${pidFile}"\nexec /bin/sleep 30`);

    const result = await runCli(
      [
        "desktop",
        "exec",
        "--session",
        id,
        "--window-timeout",
        "100",
        "--json",
        "--",
        command,
      ],
      env,
      projectDir,
    );
    expect(result.code).toBe(1);
    const errors = parseJson(result).errors.join("\n");
    expect(errors).toContain("may have escaped the lab");
    expect(errors).toContain("opened on your real desktop");
    expect(errors).toContain("Pickforge stopped process group");
    expect(errors).toContain("--window-timeout");
    const processGroupId = Number(fs.readFileSync(pidFile, "utf8").trim());
    await waitFor(() => !isProcessGroupAlive(processGroupId));
    expect(isProcessGroupAlive(processGroupId)).toBe(false);
  });

  it("screenshots without xdotool and reports that window counting is unavailable", async () => {
    const projectDir = makeProjectDir();
    const fixture = path.join(tmpDir, "mini.png");
    fs.writeFileSync(fixture, MINI_PNG);
    const env = makeEnv({
      bins: {
        import:
          `for arg in "$@"; do out="$arg"; done\n/bin/cp "${fixture}" "$out"`,
      },
    });
    const id = writeDesktopSessionRecord(env, projectDir, ":95");
    const out = path.join(tmpDir, "without-xdotool.png");

    const json = await runCli(
      ["desktop", "screenshot", "--session", id, "--out", out, "--json"],
      env,
      projectDir,
    );
    expect(json.code).toBe(0);
    const report = parseJson(json);
    expect(report.windowCount).toBeUndefined();
    expect(report.imageSize).toEqual({ width: 1, height: 1 });
    expect(report.displaySize).toEqual({ width: 1, height: 1 });
    expect(report.scale).toBe(1);
    expect(report.inputCoordinates).toBe("image-pixels");
    expect(report.warnings).toEqual([expect.stringContaining("xdotool")]);
    expect(report.warnings[0]).toContain("missing");
    expect(report.warnings[0]).not.toContain("escaped the lab");

    const text = await runCli(
      ["desktop", "screenshot", "--session", id, "--out", out],
      env,
      projectDir,
    );
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("warning: xdotool is missing");
    expect(text.stdout).not.toContain("escaped the lab");
  }, cliSpawnTimeout(2));

  it.each(["query", "baseline"])("redacts failed %s observations in text, JSON and journals", async (kind) => {
    const projectDir = makeProjectDir();
    const fixture = path.join(tmpDir, "redaction-frame.png");
    fs.writeFileSync(fixture, encodePng(16, 16, Buffer.alloc(768)));
    const fail = `echo "actionable ${PLANTED_TOKEN}" >&2; exit 1`;
    const capture = `for arg in "$@"; do out="$arg"; done\n/bin/cp "${fixture}" "$out"`;
    const env = makeEnv({ realPath: true, bins: {
      xdotool: fail,
      import: kind === "capture" ? fail : capture,
      maim: kind === "capture" ? fail : capture,
      convert: fail,
      magick: fail,
    } });
    const id = writeDesktopSessionRecord(env, projectDir, ":94");
    const mode = kind === "query" ? ["--window", "Never"] : kind === "baseline"
      ? ["--changed-from", path.join(projectDir, `missing-${PLANTED_TOKEN}.png`)] : ["--stable", "100"];
    for (const format of [[], ["--json"]]) {
      const result = await runCli(["desktop", "wait", "--session", id, ...mode, "--timeout", "2000", ...format], env, projectDir);
      expect(result.code).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain(PLANTED_TOKEN);
      expect(output).toContain(kind === "baseline" ? "ENOENT" : "actionable");
    }
    const runs = await listRuns(projectDir, env);
    const journals = await Promise.all(runs.map((run) => readActions(path.join(projectDir, ".picklab", "runs", run.runId))));
    const waits = journals.flat().filter((record) => "tool" in record && record.tool === "desktop_wait");
    expect(waits).toHaveLength(2);
    expect(waits).toEqual([expect.objectContaining({ status: "error" }), expect.objectContaining({ status: "error" })]);
    expect(JSON.stringify(waits)).not.toContain(PLANTED_TOKEN);
  }, cliSpawnTimeout(2));

  it("waits for a window name and times out an unchanged baseline", async () => {
    const projectDir = makeProjectDir();
    const fixture = path.join(tmpDir, "wait-base.png");
    fs.writeFileSync(fixture, MINI_PNG);
    const env = makeEnv({
      realPath: true,
      bins: {
        import: `for arg in "$@"; do out="$arg"; done\n/bin/cp "${fixture}" "$out"`,
        maim: `for arg in "$@"; do out="$arg"; done\n/bin/cp "${fixture}" "$out"`,
        xdotool:
          'case "$1" in\n  search) echo 9 ;;\n  getwindowname) echo Demo App ;;\nesac',
      },
    });
    const id = writeDesktopSessionRecord(env, projectDir, ":94");
    const named = await runCli(
      ["desktop", "wait", "--session", id, "--window", "Demo", "--timeout", "1000", "--json"],
      env,
      projectDir,
    );
    expect(named.code).toBe(0);
    expect(parseJson(named).reason).toBe("window");
    const timed = await runCli(
      ["desktop", "wait", "--session", id, "--changed-from", fixture, "--timeout", "200", "--json"],
      env,
      projectDir,
    );
    expect(timed.code).toBe(0);
    expect(parseJson(timed).reason).toBe("timeout");
    expect(parseJson(timed).sampled).toBe(true);

    const secretEnv = makeEnv({
      bins: {
        xdotool:
          `case "$1" in\n  search) echo 3 ;;\n  getwindowname) echo token=${PLANTED_TOKEN} ;;\nesac`,
      },
    });
    const secretId = writeDesktopSessionRecord(secretEnv, projectDir, ":93");
    const redacted = await runCli(
      ["desktop", "wait", "--session", secretId, "--window", "token", "--timeout", "1000", "--json"],
      secretEnv,
      projectDir,
    );
    expect(redacted.code).toBe(0);
    expect(redacted.stdout).not.toContain(PLANTED_TOKEN);
    expect(parseJson(redacted).window.name).not.toContain(PLANTED_TOKEN);
  }, cliSpawnTimeout(3));

  it(
    "screenshots into a run directory with a manifest entry",
    async () => {
      const env = makeEnv({
        realPath: true,
        bins: { xdotool: "exit 1" },
      });
      const projectDir = makeProjectDir();
      await runCli(
        ["session", "create", "--type", "desktop", "--json"],
        env,
        projectDir,
      );

      const result = await runCli(
        ["desktop", "screenshot", "--json", "--project-dir", projectDir],
        env,
      );
      expect(result.code).toBe(0);
      const report = parseJson(result);
      expect(report.ok).toBe(true);
      expect(report.windowCount).toBe(0);
      expect(report.warnings).toEqual([
        expect.stringContaining("may have escaped the lab"),
      ]);
      expect(report.runId).toMatch(/-desktop/);
      expect(report.path).toContain(
        path.join(projectDir, ".picklab", "runs", report.runId, "screenshots"),
      );
      const data = fs.readFileSync(report.path);
      expect(data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)).toBe(true);

      const manifest = JSON.parse(
        fs.readFileSync(path.join(report.runDir, "manifest.json"), "utf8"),
      );
      expect(manifest.status).toBe("completed");
      expect(manifest.artifacts).toHaveLength(1);
      expect(manifest.artifacts[0].type).toBe("screenshot");
      expect(manifest.artifacts[0].path).toBe(
        path.join("screenshots", "screenshot.png"),
      );

      const out = path.join(tmpDir, "explicit", "shot.png");
      const outResult = await runCli(
        ["desktop", "screenshot", "--out", out, "--json"],
        env,
        projectDir,
      );
      expect(outResult.code).toBe(0);
      expect(parseJson(outResult).path).toBe(out);
      const outData = fs.readFileSync(out);
      expect(outData.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)).toBe(
        true,
      );
    },
    60_000,
  );

  it(
    "launches an app and drives click, type, and key input",
    async () => {
      const env = makeEnv({ realPath: true });
      await runCli(
        ["session", "create", "--type", "desktop", "--json"],
        env,
        tmpDir,
      );

      const useXterm = fs.existsSync("/usr/bin/xterm");
      const app = useXterm
        ? {
            command: "xterm",
            args: ["-xrm", "XTerm.vt100.allowTitleOps: false"],
            window: "xterm",
          }
        : {
            command: "zenity",
            args: [
              "--info",
              "--text",
              "pickforge",
              "--title",
              "pickforge-cli-test",
            ],
            window: "pickforge-cli-test",
          };
      const launched = await runCli(
        [
          "desktop",
          "launch",
          "--json",
          "--wait-window",
          app.window,
          "--",
          app.command,
          ...app.args,
        ],
        env,
        tmpDir,
      );
      expect(launched.code).toBe(0);
      const launchReport = parseJson(launched);
      expect(launchReport.pid).toBeGreaterThan(0);
      expect(fs.existsSync(launchReport.logPath)).toBe(true);
      expect(launchReport.window.name).toContain(app.window);

      const click = await runCli(
        ["desktop", "click", "20", "20", "--json"],
        env,
        tmpDir,
      );
      expect(click.code).toBe(0);
      expect(parseJson(click).ok).toBe(true);

      const moved = await runCli(
        ["desktop", "move", "120", "80", "--json"],
        env,
        tmpDir,
      );
      expect(moved.code).toBe(0);
      const moveReport = parseJson(moved);
      expect(moveReport.ok).toBe(true);
      expect(moveReport.x).toBe(120);
      expect(moveReport.y).toBe(80);

      const scrolled = await runCli(
        ["desktop", "scroll", "--at", "100,100", "--json", "--", "-1", "2"],
        env,
        tmpDir,
      );
      expect(scrolled.code).toBe(0);
      const scrollReport = parseJson(scrolled);
      expect(scrollReport.ok).toBe(true);
      expect(scrollReport.deltaX).toBe(-1);
      expect(scrollReport.deltaY).toBe(2);
      expect(scrollReport.x).toBe(100);
      expect(scrollReport.y).toBe(100);

      const dragged = await runCli(
        [
          "desktop",
          "drag",
          "30",
          "30",
          "160",
          "120",
          "--duration",
          "200",
          "--json",
        ],
        env,
        tmpDir,
      );
      expect(dragged.code).toBe(0);
      const dragReport = parseJson(dragged);
      expect(dragReport.ok).toBe(true);
      expect(dragReport.fromX).toBe(30);
      expect(dragReport.toY).toBe(120);
      expect(dragReport.button).toBe(1);

      const doubleClicked = await runCli(
        ["desktop", "double-click", "40", "40", "--json"],
        env,
        tmpDir,
      );
      expect(doubleClicked.code).toBe(0);
      const doubleReport = parseJson(doubleClicked);
      expect(doubleReport.ok).toBe(true);
      expect(doubleReport.button).toBe(1);

      const typed = await runCli(
        ["desktop", "type", "echo hi", "--json"],
        env,
        tmpDir,
      );
      expect(typed.code).toBe(0);
      expect(parseJson(typed).length).toBe(7);

      const keyed = await runCli(
        ["desktop", "key", "Return", "--json"],
        env,
        tmpDir,
      );
      expect(keyed.code).toBe(0);
      expect(parseJson(keyed).key).toBe("Return");
    },
    cliSpawnTimeout(9),
  );
});
