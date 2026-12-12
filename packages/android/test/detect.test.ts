import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { PATH_CACHE_REVALIDATE_MS } from "@pickforge/lab-core";
import {
  clearSdkLookupCache,
  detectAndroidEnvironment,
  detectKvm,
  detectSdkRoot,
  findSdkTool,
  listSystemImages,
  sdkmanagerInstallCommand,
  sdkmanagerPackageInstallCommand,
  systemImageInstalled,
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-android-sdk-"));

afterEach(() => {
  vi.restoreAllMocks();
  clearSdkLookupCache();
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeDir(...segments: string[]): string {
  const dir = path.join(tmpRoot, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeExecutable(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

describe("detectSdkRoot", () => {
  it("prefers ANDROID_HOME over ANDROID_SDK_ROOT", () => {
    const home = makeDir("sdk-home");
    const root = makeDir("sdk-root");
    expect(
      detectSdkRoot({
        env: { ANDROID_HOME: home, ANDROID_SDK_ROOT: root },
        commonPaths: [],
      }),
    ).toBe(home);
  });

  it("skips a nonexistent ANDROID_HOME and uses ANDROID_SDK_ROOT", () => {
    const root = makeDir("sdk-root2");
    expect(
      detectSdkRoot({
        env: {
          ANDROID_HOME: path.join(tmpRoot, "does-not-exist"),
          ANDROID_SDK_ROOT: root,
        },
        commonPaths: [],
      }),
    ).toBe(root);
  });

  it("falls back to the first existing common path", () => {
    const common = makeDir("common", "Android", "Sdk");
    expect(
      detectSdkRoot({
        env: {},
        commonPaths: [path.join(tmpRoot, "missing"), common],
      }),
    ).toBe(common);
  });
});

describe("findSdkTool / detectSdkTools", () => {
  it("falls back to tools/bin for legacy sdk layouts", () => {
    const sdk = makeDir("sdk-legacy");
    writeExecutable(path.join(sdk, "tools", "bin", "avdmanager"));
    expect(findSdkTool(sdk, "avdmanager", { PATH: "" })).toBe(
      path.join(sdk, "tools", "bin", "avdmanager"),
    );
  });

  it("falls back to PATH for adb when the sdk lacks platform-tools", () => {
    const sdk = makeDir("sdk-no-pt");
    const bin = makeDir("fake-path-bin");
    writeExecutable(path.join(bin, "adb"));
    expect(findSdkTool(sdk, "adb", { PATH: bin })).toBe(path.join(bin, "adb"));
    expect(findSdkTool(null, "adb", { PATH: bin })).toBe(path.join(bin, "adb"));
  });

  it("probes versioned cmdline-tools dirs, picking the highest version", () => {
    const sdk = makeDir("sdk-versioned");
    writeExecutable(path.join(sdk, "cmdline-tools", "9.0", "bin", "sdkmanager"));
    writeExecutable(path.join(sdk, "cmdline-tools", "16.0", "bin", "sdkmanager"));
    expect(findSdkTool(sdk, "sdkmanager", { PATH: "" })).toBe(
      path.join(sdk, "cmdline-tools", "16.0", "bin", "sdkmanager"),
    );
  });

  it("falls back to a bare cmdline-tools/bin layout", () => {
    const sdk = makeDir("sdk-bare-cmdline");
    writeExecutable(path.join(sdk, "cmdline-tools", "bin", "sdkmanager"));
    expect(findSdkTool(sdk, "sdkmanager", { PATH: "" })).toBe(
      path.join(sdk, "cmdline-tools", "bin", "sdkmanager"),
    );
  });

  it("recovers repaired cmdline-tools symlinks, racy platform-tools misses, and HOME changes", () => {
    const past = new Date(Date.now() - 10_000);
    const sdk = makeDir("sdk-cache-edge");
    const cmdlineRoot = makeDir("sdk-cache-edge", "cmdline-tools");
    const extTarget = path.join(tmpRoot, "ext-cmdline-16");
    fs.symlinkSync(extTarget, path.join(cmdlineRoot, "16"));
    fs.utimesSync(cmdlineRoot, past, past);
    fs.utimesSync(sdk, past, past);

    let monoNow = 50_000;
    vi.spyOn(performance, "now").mockImplementation(() => monoNow);
    expect(findSdkTool(sdk, "sdkmanager", { PATH: "" })).toBeNull();

    // Create external symlink target and advance past monotonic TTL.
    writeExecutable(path.join(extTarget, "bin", "sdkmanager"));
    monoNow += PATH_CACHE_REVALIDATE_MS + 1;
    expect(findSdkTool(sdk, "sdkmanager", { PATH: "" })).toBe(
      path.join(cmdlineRoot, "16", "bin", "sdkmanager"),
    );

    // Racy platform-tools inside an old SDK (root explicitly backdated after creating ptDir)
    // must not cache an adb miss.
    const ptDir = makeDir("sdk-cache-edge", "platform-tools");
    fs.utimesSync(sdk, past, past);
    const ptMtime = Number(fs.statSync(ptDir, { bigint: true }).mtimeNs / 1_000_000n);
    vi.spyOn(Date, "now").mockReturnValue(ptMtime + 5);
    expect(findSdkTool(sdk, "adb", { PATH: "" })).toBeNull();
    const adbPath = path.join(ptDir, "adb");
    writeExecutable(adbPath);
    expect(findSdkTool(sdk, "adb", { PATH: "" })).toBe(adbPath);

    // Racy cmdline-tools inside an old SDK must not cache an sdkmanager miss.
    const sdk2 = makeDir("sdk-racy-cmdline");
    const cmdline2 = makeDir("sdk-racy-cmdline", "cmdline-tools");
    fs.utimesSync(sdk2, past, past);
    const cmdMtime = Number(fs.statSync(cmdline2, { bigint: true }).mtimeNs / 1_000_000n);
    vi.spyOn(Date, "now").mockReturnValue(cmdMtime + 5);
    expect(findSdkTool(sdk2, "sdkmanager", { PATH: "" })).toBeNull();
    const smPath = path.join(cmdline2, "16", "bin", "sdkmanager");
    writeExecutable(smPath);
    expect(findSdkTool(sdk2, "sdkmanager", { PATH: "" })).toBe(smPath);

    // Changing HOME updates automatic SDK discovery immediately.
    const homeA = makeDir("home-a");
    const homeB = makeDir("home-b");
    const adbA = path.join(homeA, "Android", "Sdk", "platform-tools", "adb");
    const adbB = path.join(homeB, "Android", "Sdk", "platform-tools", "adb");
    writeExecutable(adbA);
    writeExecutable(adbB);
    for (const d of [
      path.join(homeA, "Android", "Sdk"),
      path.join(homeA, "Android", "Sdk", "platform-tools"),
      path.join(homeB, "Android", "Sdk"),
      path.join(homeB, "Android", "Sdk", "platform-tools"),
    ]) {
      fs.utimesSync(d, past, past);
    }
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = homeA;
      expect(findSdkTool(undefined, "adb", { PATH: "" })).toBe(adbA);
      process.env.HOME = homeB;
      expect(findSdkTool(undefined, "adb", { PATH: "" })).toBe(adbB);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("keys relative SDK roots by cwd and delegates PATH fallback to core racy handling", () => {
    const past = new Date(Date.now() - 10_000);
    const dirA = makeDir("cwd-a");
    const dirB = makeDir("cwd-b");
    const adbA = path.join(dirA, "sdk", "platform-tools", "adb");
    writeExecutable(adbA);
    makeDir("cwd-b", "sdk", "platform-tools");
    for (const d of [
      path.join(dirA, "sdk"),
      path.join(dirA, "sdk", "platform-tools"),
      path.join(dirB, "sdk"),
      path.join(dirB, "sdk", "platform-tools"),
    ]) {
      fs.utimesSync(d, past, past);
    }

    const prevCwd = process.cwd();
    try {
      process.chdir(dirA);
      expect(findSdkTool("sdk", "adb", { PATH: "" })).toBe(
        path.join("sdk", "platform-tools", "adb"),
      );
      process.chdir(dirB);
      expect(findSdkTool("sdk", "adb", { PATH: "" })).toBeNull();
    } finally {
      process.chdir(prevCwd);
    }

    // Old SDK missing adb + racy PATH dir: findSdkTool must not cache the PATH miss.
    const oldSdk = makeDir("old-sdk-racy-path");
    const racyBin = makeDir("racy-path-bin");
    fs.utimesSync(oldSdk, past, past);
    const binMtime = Number(fs.statSync(racyBin, { bigint: true }).mtimeNs / 1_000_000n);
    vi.spyOn(Date, "now").mockReturnValue(binMtime + 5);
    expect(findSdkTool(oldSdk, "adb", { PATH: racyBin })).toBeNull();
    const pathAdb = path.join(racyBin, "adb");
    writeExecutable(pathAdb);
    expect(findSdkTool(oldSdk, "adb", { PATH: racyBin })).toBe(pathAdb);

    // Relative HOME in automatic SDK discovery keys by cwd.
    const relHomeA = makeDir("rel-home-a");
    const relHomeB = makeDir("rel-home-b");
    const relAdb = path.join(relHomeA, "home", "Android", "Sdk", "platform-tools", "adb");
    writeExecutable(relAdb);
    makeDir("rel-home-b", "home", "Android", "Sdk", "platform-tools");
    for (const d of [
      path.join(relHomeA, "home", "Android", "Sdk"),
      path.join(relHomeA, "home", "Android", "Sdk", "platform-tools"),
      path.join(relHomeB, "home", "Android", "Sdk"),
      path.join(relHomeB, "home", "Android", "Sdk", "platform-tools"),
    ]) {
      fs.utimesSync(d, past, past);
    }
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = "home";
      process.chdir(relHomeA);
      expect(findSdkTool(undefined, "adb", { PATH: "" })).toBe(
        path.join("home", "Android", "Sdk", "platform-tools", "adb"),
      );
      process.chdir(relHomeB);
      expect(findSdkTool(undefined, "adb", { PATH: "" })).toBeNull();

      // Empty explicit SDK root and empty HOME also resolve relative to cwd.
      const emptyRootA = path.join(relHomeA, "home", "Android", "Sdk");
      const emptyRootB = path.join(relHomeB, "home", "Android", "Sdk");
      process.chdir(emptyRootA);
      expect(findSdkTool("", "adb", { PATH: "" })).toBe(path.join("platform-tools", "adb"));
      process.chdir(emptyRootB);
      expect(findSdkTool("", "adb", { PATH: "" })).toBeNull();

      process.env.HOME = "";
      process.chdir(path.join(relHomeA, "home"));
      expect(findSdkTool(undefined, "adb", { PATH: "" })).toBe(
        path.join("Android", "Sdk", "platform-tools", "adb"),
      );
      process.chdir(path.join(relHomeB, "home"));
      expect(findSdkTool(undefined, "adb", { PATH: "" })).toBeNull();
    } finally {
      process.chdir(prevCwd);
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }

    // Positive SDK cache entries expire on the monotonic clock so newer versions win.
    clearSdkLookupCache();
    const capSdk = makeDir("sdk-ttl-cap");
    const capCmdline = makeDir("sdk-ttl-cap", "cmdline-tools");
    const capOldSm = path.join(capCmdline, "12.0", "bin", "sdkmanager");
    writeExecutable(capOldSm);
    for (const d of [capSdk, capCmdline, path.join(capCmdline, "12.0"), path.join(capCmdline, "12.0", "bin")]) {
      fs.utimesSync(d, past, past);
    }
    let mono = 500_000;
    vi.spyOn(performance, "now").mockImplementation(() => mono);
    expect(findSdkTool(capSdk, "sdkmanager", { PATH: "" })).toBe(capOldSm);
    // Install a higher-priority cmdline-tools version; cached positive hit holds until TTL expires.
    const capNewSm = path.join(capCmdline, "16.0", "bin", "sdkmanager");
    const capNewAvd = path.join(capCmdline, "16.0", "bin", "avdmanager");
    writeExecutable(capNewSm);
    writeExecutable(capNewAvd);
    expect(findSdkTool(capSdk, "avdmanager", { PATH: "" })).toBe(capNewAvd);
    mono = 500_000 + PATH_CACHE_REVALIDATE_MS + 1;
    expect(findSdkTool(capSdk, "sdkmanager", { PATH: "" })).toBe(capNewSm);

    // Removed cwd with explicit null SDK and unused relative ANDROID_HOME must not throw.
    const gone = makeDir("sdk-gone-cwd");
    try {
      process.chdir(gone);
      fs.rmSync(gone, { recursive: true, force: true });
      expect(
        findSdkTool(null, "adb", { ANDROID_HOME: "relative-unused", PATH: racyBin }),
      ).toBe(pathAdb);
    } finally {
      process.chdir(prevCwd);
    }
  });
});

describe("listSystemImages", () => {
  it("parses the system-images directory tree", () => {
    const sdk = makeDir("sdk-images");
    makeDir("sdk-images", "system-images", "android-34", "google_apis", "x86_64");
    makeDir("sdk-images", "system-images", "android-34", "google_apis", "arm64-v8a");
    makeDir("sdk-images", "system-images", "android-30", "default", "x86_64");
    fs.writeFileSync(
      path.join(sdk, "system-images", "android-34", "stray-file"),
      "x",
    );

    const images = listSystemImages(sdk);
    expect(images.map((image) => image.packageId)).toEqual([
      "system-images;android-30;default;x86_64",
      "system-images;android-34;google_apis;arm64-v8a",
      "system-images;android-34;google_apis;x86_64",
    ]);
    expect(images[0]).toMatchObject({
      api: "android-30",
      tag: "default",
      abi: "x86_64",
    });
  });

  it("returns an empty list when system-images is absent", () => {
    const sdk = makeDir("sdk-no-images");
    expect(listSystemImages(sdk)).toEqual([]);
  });

  it("follows symlinked directories so listing matches systemImageInstalled", () => {
    const external = makeDir("external-google-apis");
    makeDir("external-google-apis", "x86_64");
    const sdk = makeDir("sdk-symlinked");
    makeDir("sdk-symlinked", "system-images", "android-34");
    fs.symlinkSync(
      external,
      path.join(sdk, "system-images", "android-34", "google_apis"),
    );
    const packageId = "system-images;android-34;google_apis;x86_64";
    expect(listSystemImages(sdk).map((image) => image.packageId)).toEqual([
      packageId,
    ]);
    expect(systemImageInstalled(sdk, packageId)).toBe(true);
  });

  it("reports installation state for a specific image", () => {
    const sdk = makeDir("sdk-installed");
    makeDir("sdk-installed", "system-images", "android-34", "google_apis", "x86_64");
    expect(
      systemImageInstalled(sdk, "system-images;android-34;google_apis;x86_64"),
    ).toBe(true);
    expect(
      systemImageInstalled(sdk, "system-images;android-35;google_apis;x86_64"),
    ).toBe(false);
  });
});

describe("sdkmanagerInstallCommand", () => {
  it("returns the exact sdkmanager command for an image id", () => {
    expect(
      sdkmanagerInstallCommand("system-images;android-34;google_apis;x86_64"),
    ).toBe('sdkmanager "system-images;android-34;google_apis;x86_64"');
  });

  it("rejects malformed image ids", () => {
    expect(() => sdkmanagerInstallCommand("platform-tools")).toThrow(
      /Invalid system image/,
    );
    expect(() =>
      sdkmanagerInstallCommand('system-images;android-34;"$(reboot)";x86_64 extra'),
    ).toThrow(/Invalid system image/);
  });
});

describe("sdkmanagerPackageInstallCommand", () => {
  it("returns the exact sdkmanager command for known SDK package ids", () => {
    expect(sdkmanagerPackageInstallCommand("cmdline-tools;latest")).toBe(
      'sdkmanager "cmdline-tools;latest"',
    );
    expect(sdkmanagerPackageInstallCommand("platform-tools")).toBe(
      'sdkmanager "platform-tools"',
    );
    expect(sdkmanagerPackageInstallCommand("emulator")).toBe(
      'sdkmanager "emulator"',
    );
  });

  it("rejects unsafe SDK package ids", () => {
    expect(() =>
      sdkmanagerPackageInstallCommand('cmdline-tools;"$(reboot)"'),
    ).toThrow(/Invalid Android SDK package/);
    expect(() =>
      sdkmanagerPackageInstallCommand("platform-tools extra"),
    ).toThrow(/Invalid Android SDK package/);
  });
});

describe("detectKvm", () => {
  it("reports an accessible fake kvm node as supported", () => {
    const kvmPath = path.join(makeDir("dev"), "kvm");
    fs.writeFileSync(kvmPath, "", { mode: 0o660 });
    const status = detectKvm(kvmPath);
    expect(status).toEqual({
      exists: true,
      readable: true,
      writable: true,
      supported: true,
    });
  });

  it("reports an inaccessible kvm node as unsupported", () => {
    const kvmPath = path.join(makeDir("dev-locked"), "kvm");
    fs.writeFileSync(kvmPath, "", { mode: 0o000 });
    const status = detectKvm(kvmPath);
    expect(status.exists).toBe(true);
    expect(status.supported).toBe(false);
  });
});

describe("detectAndroidEnvironment", () => {
  it("returns nulls and empties when nothing is installed", () => {
    const detected = detectAndroidEnvironment({
      env: { PATH: "" },
      commonPaths: [],
      kvmPath: path.join(tmpRoot, "no-kvm-2"),
    });
    expect(detected.sdkRoot).toBeNull();
    expect(detected.tools.adb).toBeNull();
    expect(detected.systemImages).toEqual([]);
    expect(detected.kvm.supported).toBe(false);
  });
});
