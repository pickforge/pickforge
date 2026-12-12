import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { globalConfigPath } from "@pickforge/lab-core";
import { cliSpawnTimeout } from "./spawn-timeout.js";
import { holdTestPortLock } from "../../android/test/port-lock.js";
import {
  makeEnv,
  makeFakeAndroidSdk,
  makeProjectDir,
  parseJson,
  runCli,
  tmpDir,
  waitFor,
} from "./commands-harness.js";

describe("pickforge-lab session (desktop)", () => {
  it(
    "creates, reports, and destroys a desktop session",
    async () => {
      const env = makeEnv({ realPath: true });

      const created = await runCli(
        ["session", "create", "--type", "desktop", "--json"],
        env,
        tmpDir,
      );
      expect(created.code).toBe(0);
      const createReport = parseJson(created);
      expect(createReport.ok).toBe(true);
      expect(createReport.errors).toEqual([]);
      expect(createReport.sessions).toHaveLength(1);
      const session = createReport.sessions[0];
      expect(session.id).toMatch(/^desk-[0-9a-f]+$/);
      expect(session.type).toBe("desktop");
      expect(session.display).toMatch(/^:\d+$/);

      const status = await runCli(
        ["session", "status", session.id, "--json"],
        env,
      );
      expect(status.code).toBe(0);
      const statusReport = parseJson(status);
      expect(statusReport.sessions[0].status).toBe("running");
      expect(statusReport.sessions[0].desktop.homePolicy).toBe("private");
      expect(statusReport.sessions[0].desktop.display).toBe(session.display);
      expect(statusReport.sessions[0].desktop.xvfbAlive).toBe(true);
      expect(statusReport.sessions[0].desktop.displayAlive).toBe(true);

      const all = parseJson(await runCli(["session", "status", "--json"], env));
      expect(all.sessions.map((entry: any) => entry.id)).toContain(session.id);

      const destroyed = await runCli(
        ["session", "destroy", session.id, "--json"],
        env,
      );
      expect(destroyed.code).toBe(0);
      expect(parseJson(destroyed).destroyed).toEqual([session.id]);

      const after = await runCli(
        ["session", "status", session.id, "--json"],
        env,
      );
      expect(after.code).toBe(1);
      const afterReport = parseJson(after);
      expect(afterReport.ok).toBe(false);
      expect(afterReport.errors.join("\n")).toContain("not found");
    },
    60_000,
  );

  it("fails destroy without an id or --all", async () => {
    const env = makeEnv();
    const result = await runCli(["session", "destroy", "--json"], env);
    expect(result.code).toBe(1);
    expect(parseJson(result).errors.join("\n")).toContain("--all");
  });

  it("fails destroy for an unknown session id", async () => {
    const env = makeEnv();
    const result = await runCli(
      ["session", "destroy", "desk-ffffffff", "--json"],
      env,
    );
    expect(result.code).toBe(1);
    expect(parseJson(result).errors.join("\n")).toContain("not found");
  });

  describe("desktop+android with a fake sdk", () => {
    // The android leg probes from the 5556 floor like `android start`.
    holdTestPortLock("auto-floor");

    it(
      "cleans up the desktop leg when the android leg of desktop+android fails",
      async () => {
        const { sdk } = makeFakeAndroidSdk({
          emulatorExits: true,
          bootCompleted: "0",
        });
        const env = makeEnv({ realPath: true, extra: { ANDROID_HOME: sdk } });

        const result = await runCli(
          ["session", "create", "--type", "desktop+android", "--json"],
          env,
          tmpDir,
        );
        expect(result.code).toBe(1);
        const report = parseJson(result);
        expect(report.ok).toBe(false);
        expect(report.errors.length).toBeGreaterThan(0);

        const status = parseJson(await runCli(["session", "status", "--json"], env));
        const desktops = status.sessions.filter(
          (entry: any) => entry.type === "desktop",
        );
        expect(desktops).toEqual([]);
      },
      60_000,
    );
  });
  it(
    "watches in a browser viewer and leaves VNC alive after the browser exits",
    async () => {
      const viewerArgs = path.join(tmpDir, "viewer-args");
      // A fake browser first on PATH, so no real browser ever opens.
      const env = makeEnv({
        realPath: true,
        bins: {
          chromium: `printf '%s\\n' "$@" > "${viewerArgs}"`,
        },
        extra: { DISPLAY: ":0" },
      });
      const created = parseJson(
        await runCli(
          ["session", "create", "--type", "desktop", "--json"],
          env,
          tmpDir,
        ),
      ).sessions[0];

      const watchedResult = await runCli(
        ["watch", "--session", created.id, "--json"],
        env,
        tmpDir,
      );
      const watched = parseJson(watchedResult);
      expect(watched.ok, JSON.stringify(watched.errors)).toBe(true);
      expect(watched).toMatchObject({
        opened: true,
        browser: "chromium",
        adapter: "none",
        exitCode: 0,
        vncReused: false,
      });
      expect(watchedResult.stdout).not.toContain("#token=");
      const args = fs.readFileSync(viewerArgs, "utf8").trim().split("\n");
      expect(args[0]).toMatch(
        new RegExp(
          `^--app=http://127\\.0\\.0\\.1:${watched.bridgePort}/viewer/${watched.launchId}#token=[A-Za-z0-9_-]+&label=${created.id}%20%C2%B7%20[^&]+$`,
        ),
      );
      expect(args).toContain(`--class=pickforge-viewer-${watched.launchId}`);
      expect(args).not.toContain("--no-sandbox");

      const headlessEnv = { ...env };
      delete headlessEnv.DISPLAY;
      const headless = parseJson(
        await runCli(
          ["watch", "--session", created.id, "--json"],
          headlessEnv,
          tmpDir,
        ),
      );
      expect(headless.opened).toBe(false);
      expect(headless.bridgePort).toBe(watched.bridgePort);
      expect(headless.bridgeReused).toBe(true);
      expect(headless.url).toContain(`http://127.0.0.1:${watched.bridgePort}/viewer/`);
      expect(headless.guidance).toContain("No graphical host session");
      expect(headless.guidance).toContain(
        `ssh -N -L ${watched.bridgePort}:127.0.0.1:${watched.bridgePort}`,
      );

      const status = parseJson(
        await runCli(["session", "status", created.id, "--json"], env),
      ).sessions[0];
      expect(status.status).toBe("running");
      expect(status.desktop.xvfbAlive).toBe(true);
      expect(status.desktop.vncAlive).toBe(true);
      expect(status.desktop.vncViewOnly).toBe(true);
      expect(status.viewer).toMatchObject({
        endpoint: `vnc://127.0.0.1:${watched.vncPort}`,
        ready: true,
        readOnly: true,
      });
    },
    60_000,
  );

  it(
    "applies auto/manual viewer mode with one-shot overrides",
    async () => {
      const opens = path.join(tmpDir, "viewer-opens");
      // The fake browser stays open until the test releases it, and records
      // when it exits. The 30 s bound only ends it if the CLI waits for it.
      const release = path.join(tmpDir, "viewer-release");
      const exited = path.join(tmpDir, "viewer-exited");
      const env = makeEnv({
        realPath: true,
        bins: {
          chromium: [
            `printf '%s\\n' "$1" >> "${opens}"`,
            "i=0",
            `while [ ! -e "${release}" ] && [ "$i" -lt 600 ]; do sleep 0.05; i=$((i+1)); done`,
            `printf '%s\\n' "$1" >> "${exited}"`,
          ].join("\n"),
        },
        extra: { DISPLAY: ":0" },
      });
      const projectDir = makeProjectDir();
      // A repository `.picklab/config.json` setting `viewer.mode: "auto"` must
      // never turn on automatic viewer launch (#370).
      const projectConfig = path.join(projectDir, ".picklab", "config.json");
      fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
      fs.writeFileSync(projectConfig, JSON.stringify({ viewer: { mode: "auto" } }));
      const projectAutoOnly = parseJson(
        await runCli(
          ["session", "create", "--type", "desktop", "--json"],
          env,
          projectDir,
        ),
      );
      expect(projectAutoOnly.ok).toBe(true);
      expect(projectAutoOnly.viewer).toBeUndefined();
      expect(fs.existsSync(opens)).toBe(false);
      await runCli(["session", "destroy", projectAutoOnly.sessions[0].id, "--json"], env, projectDir);

      // Setting `viewer.mode: "auto"` in the user-owned global config enables auto launch.
      const configPath = globalConfigPath(env);
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({ viewer: { mode: "auto" } }));

      const automatic = parseJson(
        await runCli(
          ["session", "create", "--type", "desktop", "--json"],
          env,
          projectDir,
        ),
      );
      expect(automatic.viewer.opened).toBe(true);
      // The CLI returned while the browser was still open.
      expect(fs.existsSync(exited)).toBe(false);
      await waitFor(() => fs.existsSync(opens));
      expect(fs.readFileSync(opens, "utf8").trim().split("\n")).toHaveLength(1);
      fs.writeFileSync(release, "");
      await waitFor(() => fs.existsSync(exited), 20_000);

      const disabledResult = await runCli(
        [
          "session",
          "create",
          "--type",
          "desktop",
          "--inherit-home",
          "--no-viewer",
          "--json",
        ],
        env,
        projectDir,
      );
      expect(disabledResult.code).toBe(0);
      const disabled = parseJson(disabledResult);
      expect(disabled.ok).toBe(true);
      expect(disabled.errors).toEqual([]);
      expect(disabled.sessions).toHaveLength(1);
      expect(disabled.viewer).toBeUndefined();
      expect(fs.readFileSync(opens, "utf8").trim().split("\n")).toHaveLength(1);
      const inherited = disabled.sessions[0];
      expect(inherited.id).toMatch(/^desk-[0-9a-f]+$/);
      expect(inherited.type).toBe("desktop");
      expect(inherited.display).toMatch(/^:\d+$/);

      const inheritedById = await runCli(
        ["session", "status", inherited.id, "--json"],
        env,
      );
      expect(inheritedById.code).toBe(0);
      const inheritedStatus = parseJson(inheritedById).sessions[0];
      expect(inheritedStatus.status).toBe("running");
      expect(inheritedStatus.desktop.homePolicy).toBe("inherit");
      expect(inheritedStatus.desktop.display).toBe(inherited.display);
      expect(inheritedStatus.desktop.xvfbAlive).toBe(true);
      expect(inheritedStatus.desktop.displayAlive).toBe(true);

      const allSessions = parseJson(
        await runCli(["session", "status", "--json"], env),
      ).sessions;
      expect(allSessions.map((entry: any) => entry.id)).toContain(inherited.id);

      const destroyedInherited = await runCli(
        ["session", "destroy", inherited.id, "--json"],
        env,
      );
      expect(destroyedInherited.code).toBe(0);
      expect(parseJson(destroyedInherited).destroyed).toEqual([inherited.id]);

      const afterInherited = await runCli(
        ["session", "status", inherited.id, "--json"],
        env,
      );
      expect(afterInherited.code).toBe(1);
      const afterInheritedReport = parseJson(afterInherited);
      expect(afterInheritedReport.ok).toBe(false);
      expect(afterInheritedReport.errors.join("\n")).toContain("not found");

      const beforeConflict = allSessions.length - 1;
      const conflict = await runCli(
        [
          "session",
          "create",
          "--type",
          "desktop",
          "--vnc-control",
          "--viewer",
          "--json",
        ],
        env,
        projectDir,
      );
      expect(conflict.code).toBe(1);
      expect(parseJson(conflict).errors.join("\n")).toContain(
        "--viewer cannot be combined with --vnc-control",
      );
      expect(
        parseJson(await runCli(["session", "status", "--json"], env)).sessions,
      ).toHaveLength(beforeConflict);

      const controlled = parseJson(
        await runCli(
          [
            "session",
            "create",
            "--type",
            "desktop",
            "--vnc-control",
            "--json",
          ],
          env,
          projectDir,
        ),
      );
      expect(controlled.ok).toBe(true);
      expect(controlled.viewer).toMatchObject({
        opened: false,
        suppressed: true,
      });
      expect(controlled.viewer.reason).toContain("--vnc-control");
      expect(fs.readFileSync(opens, "utf8").trim().split("\n")).toHaveLength(1);

      fs.writeFileSync(
        configPath,
        JSON.stringify({ viewer: { mode: "manual" } }),
      );
      const enabled = parseJson(
        await runCli(
          [
            "session",
            "create",
            "--type",
            "desktop",
            "--viewer",
            "--json",
          ],
          env,
          projectDir,
        ),
      );
      expect(enabled.viewer.opened).toBe(true);
      await waitFor(
        () =>
          fs.existsSync(opens) &&
          fs.readFileSync(opens, "utf8").trim().split("\n").length === 2,
      );
      expect(fs.readFileSync(opens, "utf8").trim().split("\n")).toHaveLength(2);
    },
    // Ten CLI calls (including the folded inherit-home lifecycle), and two of
    // them start a viewer bridge that loads the CLI again. Under heavy load
    // this test took up to 69 s (#301).
    cliSpawnTimeout(12),
  );


  it(
    "reports a created session when the requested viewer attach fails",
    async () => {
      const env = makeEnv({
        realPath: true,
        bins: {
          x11vnc: "exit 1",
          chromium: "exit 0",
        },
        extra: { DISPLAY: ":0" },
      });
      const result = await runCli(
        [
          "session",
          "create",
          "--type",
          "desktop",
          "--viewer",
          "--json",
        ],
        env,
        tmpDir,
      );
      expect(result.code).toBe(1);
      const report = parseJson(result);
      expect(report.ok).toBe(false);
      expect(report.sessions).toHaveLength(1);
      expect(report.viewer).toMatchObject({
        sessionId: report.sessions[0].id,
        opened: false,
      });
      expect(report.errors.join("\n")).toContain(
        `Viewer failed after creating session ${report.sessions[0].id}`,
      );
      const status = parseJson(
        await runCli(
          ["session", "status", report.sessions[0].id, "--json"],
          env,
        ),
      );
      expect(status.sessions[0].status).toBe("running");
    },
    60_000,
  );
});
