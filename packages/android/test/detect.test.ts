import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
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
