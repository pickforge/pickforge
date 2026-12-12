import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadConfig,
  loadGlobalConfig,
  saveGlobalConfig,
  saveProjectConfig,
} from "../src/config.js";

let home: string;
let project: string;
let env: { PICKFORGE_HOME: string };

beforeEach(async () => {
  home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pickforge-home-"));
  project = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pickforge-lab-proj-"));
  env = { PICKFORGE_HOME: home };
});

afterEach(async () => {
  await fs.promises.rm(home, { recursive: true, force: true });
  await fs.promises.rm(project, { recursive: true, force: true });
});

describe("loadConfig", () => {
  it("applies global config over defaults", async () => {
    await saveGlobalConfig(
      {
        profile: "android",
        android: { avdName: "global-avd" },
      },
      env,
    );
    const config = await loadConfig(project, env);
    expect(config.profile).toBe("android");
    expect(config.android?.avdName).toBe("global-avd");
    expect(config.labUser?.name).toBe("pickforge-lab");
  });

  it("applies project config over global config", async () => {
    await saveGlobalConfig({ android: { avdName: "global-avd" } }, env);
    await saveProjectConfig(project, { android: { avdName: "project-avd" } });
    const config = await loadConfig(project, env);
    expect(config.android?.avdName).toBe("project-avd");
  });

  it("deep-merges nested objects across layers", async () => {
    await saveGlobalConfig(
      {
        android: { avdName: "global-avd" },
        labUser: { name: "global-user" },
      },
      env,
    );
    await saveProjectConfig(project, { labUser: { home: "/proj/home" } });
    const config = await loadConfig(project, env);
    expect(config.android?.avdName).toBe("global-avd");
    expect(config.labUser?.name).toBe("global-user");
    expect(config.labUser?.home).toBe("/proj/home");
  });

  it("round-trips unknown keys", async () => {
    await saveProjectConfig(project, {
      custom: { nested: { value: 42 } },
      flag: true,
    });
    const config = await loadConfig(project, env);
    expect(config.custom).toEqual({ nested: { value: 42 } });
    expect(config.flag).toBe(true);
  });
});

describe("loadGlobalConfig", () => {
  it("reads only the global config layer and ignores project config (#370)", async () => {
    await saveProjectConfig(project, { viewer: { mode: "auto" } });
    expect((await loadGlobalConfig(env)).viewer?.mode).toBeUndefined();

    await saveGlobalConfig({ viewer: { mode: "auto" } }, env);
    expect((await loadGlobalConfig(env)).viewer?.mode).toBe("auto");
  });
});

describe("loadConfig legacy home fallback", () => {
  it("reads an existing ~/.picklab global config when PICKFORGE_HOME is unset and the new default has nothing yet", async () => {
    const fakeHome = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "pickforge-lab-fakehome-"),
    );
    const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    try {
      const legacyConfigDir = path.join(fakeHome, ".picklab");
      await fs.promises.mkdir(legacyConfigDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(legacyConfigDir, "config.json"),
        JSON.stringify({ profile: "android" }),
      );

      const config = await loadConfig(project, {});
      expect(config.profile).toBe("android");
      // Non-destructive: nothing was written to the new default location.
      expect(
        fs.existsSync(path.join(fakeHome, ".pickforge", "lab")),
      ).toBe(false);
    } finally {
      homedirSpy.mockRestore();
      await fs.promises.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("prefers ~/.pickforge/picklab over the older ~/.picklab fallback", async () => {
    const fakeHome = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "pickforge-lab-fakehome-"),
    );
    const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    try {
      await fs.promises.mkdir(path.join(fakeHome, ".picklab"), {
        recursive: true,
      });
      await fs.promises.writeFile(
        path.join(fakeHome, ".picklab", "config.json"),
        JSON.stringify({ profile: "android" }),
      );
      await fs.promises.mkdir(
        path.join(fakeHome, ".pickforge", "picklab"),
        { recursive: true },
      );
      await fs.promises.writeFile(
        path.join(fakeHome, ".pickforge", "picklab", "config.json"),
        JSON.stringify({ profile: "generic" }),
      );

      const config = await loadConfig(project, {});
      expect(config.profile).toBe("generic");
    } finally {
      homedirSpy.mockRestore();
      await fs.promises.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("prefers the new ~/.pickforge/lab default over both fallbacks", async () => {
    const fakeHome = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "pickforge-lab-fakehome-"),
    );
    const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    try {
      for (const [dir, profile] of [
        [path.join(fakeHome, ".picklab"), "android"],
        [path.join(fakeHome, ".pickforge", "picklab"), "generic"],
        [path.join(fakeHome, ".pickforge", "lab"), "flutter-desktop"],
      ] as const) {
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(
          path.join(dir, "config.json"),
          JSON.stringify({ profile }),
        );
      }

      const config = await loadConfig(project, {});
      expect(config.profile).toBe("flutter-desktop");
    } finally {
      homedirSpy.mockRestore();
      await fs.promises.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("does not fall back to old defaults once PICKFORGE_HOME is set explicitly", async () => {
    const fakeHome = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "pickforge-lab-fakehome-"),
    );
    const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    try {
      await fs.promises.mkdir(path.join(fakeHome, ".picklab"), {
        recursive: true,
      });
      await fs.promises.writeFile(
        path.join(fakeHome, ".picklab", "config.json"),
        JSON.stringify({ profile: "android" }),
      );

      const config = await loadConfig(project, env);
      expect(config.profile).toBeUndefined();
    } finally {
      homedirSpy.mockRestore();
      await fs.promises.rm(fakeHome, { recursive: true, force: true });
    }
  });
});
