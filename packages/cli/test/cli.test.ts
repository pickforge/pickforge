import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureCliBuilt } from "./build-once.js";
import { cliSpawnTimeout } from "./spawn-timeout.js";

const cliPath = fileURLToPath(new URL("../dist/pickforge-lab.js", import.meta.url));

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseJson(result: CliResult): Record<string, any> {
  try {
    return JSON.parse(result.stdout) as Record<string, any>;
  } catch (error) {
    throw new Error(
      `CLI did not print JSON (${(error as Error).message}); ` +
        `stdout: ${result.stdout}; stderr: ${result.stderr}`,
    );
  }
}

function writeScript(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

interface FakeSdkOptions {
  images?: string[];
  avdNames?: string[];
}

function makeFakeSdk(root: string, opts: FakeSdkOptions = {}): string {
  const bin = path.join(root, "cmdline-tools", "latest", "bin");
  writeScript(path.join(bin, "sdkmanager"), "exit 0");
  // Like the real avdmanager, create the AVD's ini in the directory Pickforge
  // pins through ANDROID_AVD_HOME so the emulator can find it afterwards.
  writeScript(
    path.join(bin, "avdmanager"),
    [
      `printf '%s\\n' "$*" >> ${path.join(root, "avdmanager.log")}`,
      'name=""',
      'while [ $# -gt 0 ]; do [ "$1" = "-n" ] && name="$2"; shift; done',
      'if [ -n "$name" ] && [ -n "$ANDROID_AVD_HOME" ]; then',
      '  mkdir -p "$ANDROID_AVD_HOME" && : > "$ANDROID_AVD_HOME/$name.ini"',
      "fi",
      "exit 0",
    ].join("\n"),
  );
  const avdLines = (opts.avdNames ?? [])
    .map((name) => `echo ${name}`)
    .join("\n");
  writeScript(
    path.join(root, "emulator", "emulator"),
    avdLines === "" ? "exit 0" : avdLines,
  );
  writeScript(path.join(root, "platform-tools", "adb"), "exit 0");
  for (const image of opts.images ?? []) {
    const [, api, tag, abi] = image.split(";") as [
      string,
      string,
      string,
      string,
    ];
    fs.mkdirSync(path.join(root, "system-images", api, tag, abi), {
      recursive: true,
    });
  }
  return root;
}

interface FakeEnvOptions {
  bins?: Record<string, string>;
  sdk?: string;
  /** Stand in for a real graphical session + resolvable askpass helper
   * (locked v1 contract) so privileged steps materialize into `sudo -A`
   * instead of failing preflight. Pickforge never ships its own helper, so
   * tests that need one point SUDO_ASKPASS at a fake executable — none of
   * the fake `sudo` stand-ins below actually invoke it. */
  graphicalSudo?: boolean;
}

function makeEnv(
  tmp: string,
  opts: FakeEnvOptions = {},
): Record<string, string> {
  const home = path.join(tmp, "home");
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(opts.bins ?? {})) {
    writeScript(path.join(bin, name), body);
  }
  const env: Record<string, string> = {
    HOME: home,
    PICKFORGE_HOME: path.join(home, "state"),
    PATH: bin,
    PICKFORGE_KVM_PATH: path.join(tmp, "no-kvm"),
  };
  if (opts.sdk !== undefined) {
    env.ANDROID_HOME = opts.sdk;
  }
  if (opts.graphicalSudo === true) {
    const helper = path.join(bin, "fake-askpass");
    writeScript(helper, "exit 0");
    env.DISPLAY = ":0";
    env.SUDO_ASKPASS = helper;
  }
  return env;
}

const IMAGE = "system-images;android-34;google_apis;x86_64";

let tmpDir: string;

beforeAll(async () => {
  await ensureCliBuilt();
}, 300_000);

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-cli-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("pickforge-lab doctor", () => {
  it("exits 1 with missing required checks on a bare machine", async () => {
    const env = makeEnv(tmpDir);
    const result = await runCli(["doctor", "--json"], env, tmpDir);
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.ok).toBe(false);
    expect(report.stateDir).toBe(env.PICKFORGE_HOME);
    const byId = Object.fromEntries(
      (report.checks as Array<{ id: string; status: string }>).map((c) => [
        c.id,
        c.status,
      ]),
    );
    expect(byId["pickforge-home"]).toBe("missing");
    expect(byId["xvfb"]).toBe("missing");
    expect(byId["android-sdk"]).toBe("missing");
    expect(byId["x11vnc"]).toBe("warn");
    expect(byId["kvm"]).toBe("warn");
    expect(byId["lab-user"]).toBe("warn");
  });

  it("warns for every existing legacy state root", async () => {
    const env = makeEnv(tmpDir);
    delete env.PICKFORGE_HOME;
    const legacyHomes = [
      path.join(env.HOME, ".pickforge", "picklab"),
      path.join(env.HOME, ".picklab"),
    ];
    for (const legacyHome of legacyHomes) {
      fs.mkdirSync(legacyHome, { recursive: true });
    }

    const result = await runCli(["doctor", "--json"], env, tmpDir);

    expect(result.code).toBe(1);
    const report = parseJson(result);
    const warnings = (
      report.checks as Array<{ id: string; status: string; detail: string }>
    ).filter((check) => check.id === "legacy-home");
    expect(warnings.map((check) => check.detail)).toEqual(
      legacyHomes.map((legacyHome) =>
        expect.stringContaining(`${legacyHome} still exists`),
      ),
    );
    expect(warnings.every((check) => check.status === "warn")).toBe(true);
  });

  it.each(["warn-only", "fix-failure"])("pins text and JSON exit codes for %s", async (scenario) => {
    const labUserExists = scenario === "ok";
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"), {
      images: [IMAGE],
      avdNames: ["pickforge-avd"],
    });
    const env = makeEnv(tmpDir, {
      sdk,
      graphicalSudo: true,
      bins: {
        sudo: "exit 1",
        Xvfb: "exit 0",
        xdotool: "exit 0",
        import: "exit 0",
        x11vnc: "exit 0",
        getent: labUserExists ? "echo 'pickforge-lab:x:1000:1000::/tmp:/bin/sh'" : "exit 1",
      },
    });
    fs.mkdirSync(env.PICKFORGE_HOME!, { recursive: true });
    const kvmPath = path.join(tmpDir, "kvm");
    fs.writeFileSync(kvmPath, "", { mode: 0o660 });
    env.PICKFORGE_KVM_PATH = kvmPath;

    const args = scenario === "fix-failure" ? ["--fix", "--yes"] : [];
    const expectedCode = scenario === "fix-failure" ? 1 : 0;
    const result = await runCli(["doctor", "--json", ...args], env, tmpDir);
    expect(result.code).toBe(expectedCode);
    const report = parseJson(result);
    expect(report.ok).toBe(true);
    if (scenario === "fix-failure") {
      expect(report.fix.status).toBe("failed");
      expect(report.errors.length).toBeGreaterThan(0);
    }
    const nonOk = (
      report.checks as Array<{ id: string; status: string }>
    )
      .filter((check) => check.status !== "ok")
      .map((check) => ({ id: check.id, status: check.status }));
    expect(nonOk).toEqual(labUserExists ? [] : [{ id: "lab-user", status: "warn" }]);
    const text = await runCli(["doctor", ...args], env, tmpDir);
    expect(text.code).toBe(expectedCode);
  }, cliSpawnTimeout(2));

  it("creates the pickforge-lab home with --fix and skips privileged repairs", async () => {
    const env = makeEnv(tmpDir);
    const result = await runCli(["doctor", "--json", "--fix"], env, tmpDir);
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.fix.status).toBe("completed");
    expect(fs.statSync(env.PICKFORGE_HOME!).isDirectory()).toBe(true);
    expect(report.fix.results).toEqual([
      { id: "pickforge-home", ok: true, detail: expect.stringContaining("mkdir") },
    ]);
    const skipped = (report.fix.skipped as string[]).join("\n");
    expect(skipped).toContain("avd:");
    expect(skipped).toContain("lab-user:");
    expect(skipped).toContain(
      'sudo not found on PATH; cannot provision lab user "pickforge-lab". ' +
        "Install sudo, or create the user manually as root: " +
        "useradd -r -M -s /usr/sbin/nologin pickforge-lab",
    );
    expect((report.fix.skipped as string[]).map((entry) => entry.split(":")[0]))
      .toEqual(["avd", "lab-user"]);
  });

  it("keeps the 'lab-user: ' skip prefix when the failure is askpass-unavailable rather than sudo-missing", async () => {
    // sudo IS on PATH here (unlike the test above), so the lab-user section
    // fails preflight on the askpass capability check instead — its skip
    // reason must still carry the same "lab-user: " context its "avd: "
    // sibling does (P3 fix: prepareSections previously dropped it for this
    // failure mode).
    const env = makeEnv(tmpDir, { bins: { sudo: "exit 0" } });
    const result = await runCli(["doctor", "--json", "--fix"], env, tmpDir);
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.fix.status).toBe("completed");
    const skipped = (report.fix.skipped as string[]).join("\n");
    expect(skipped).toContain("avd:");
    expect(skipped).toMatch(/lab-user: (No graphical session detected|Graphical sudo prompts are only supported on Linux)/);
    expect((report.fix.skipped as string[]).map((entry) => entry.split(":")[0]))
      .toEqual(["avd", "lab-user"]);
  });

  it("skips AVD creation under --fix without consent in a non-interactive session", async () => {
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"), { images: [IMAGE] });
    const env = makeEnv(tmpDir, { sdk });
    const result = await runCli(["doctor", "--json", "--fix"], env, tmpDir);
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(fs.existsSync(path.join(sdk, "avdmanager.log"))).toBe(false);
    expect(fs.statSync(env.PICKFORGE_HOME!).isDirectory()).toBe(true);
    const skipped = (report.fix.skipped as string[]).join("\n");
    expect(skipped).toContain("avd: skipped (requires consent");
    expect(skipped).toContain("--yes");
    expect((report.fix.skipped as string[]).map((entry) => entry.split(":")[0]))
      .toEqual(["avd", "lab-user"]);
    expect(
      (report.fix.steps as Array<{ id: string }>).map((step) => step.id),
    ).not.toContain("create-avd");
  });

  it("creates the AVD under --fix when consent is given via --yes", async () => {
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"), { images: [IMAGE] });
    const env = makeEnv(tmpDir, { sdk });
    const result = await runCli(
      ["doctor", "--json", "--fix", "--yes"],
      env,
      tmpDir,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    const log = fs.readFileSync(path.join(sdk, "avdmanager.log"), "utf8");
    expect(log.trim()).toBe(`create avd -n pickforge-avd -k ${IMAGE}`);
    expect((report.fix.skipped as string[]).join("\n")).not.toContain("avd:");
  });

  it("prints the repair plan without applying it under --fix --dry-run", async () => {
    const env = makeEnv(tmpDir);
    const result = await runCli(
      ["doctor", "--json", "--fix", "--dry-run"],
      env,
      tmpDir,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.fix.dryRun).toBe(true);
    expect(
      (report.fix.steps as Array<{ id: string }>).map((step) => step.id),
    ).toEqual(["pickforge-home"]);
    expect(fs.existsSync(env.PICKFORGE_HOME!)).toBe(false);
  });
});

describe("pickforge-lab init", () => {
  it("writes the project config for the generic profile", async () => {
    const env = makeEnv(tmpDir);
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    const result = await runCli(
      ["init", "--profile", "generic", "--json"],
      env,
      projectDir,
    );
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.ok).toBe(true);
    expect(report.status).toBe("completed");
    const config = JSON.parse(
      fs.readFileSync(path.join(projectDir, ".picklab", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(config).toEqual({ profile: "generic" });
    expect(fs.statSync(env.PICKFORGE_HOME!).isDirectory()).toBe(true);
  });

  it("does not write anything in --dry-run", async () => {
    const env = makeEnv(tmpDir);
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    const result = await runCli(
      ["init", "--profile", "generic", "--dry-run", "--json"],
      env,
      projectDir,
    );
    expect(result.code).toBe(0);
    expect(fs.existsSync(path.join(projectDir, ".picklab"))).toBe(false);
    expect(fs.existsSync(env.PICKFORGE_HOME!)).toBe(false);
  });

  // Graphical sudo is Linux-only (locked v1 contract) — on any other
  // platform the askpass preflight check always fails first, before the
  // consent gate under test here even runs. Runs on Linux CI; skips
  // harmlessly elsewhere (see also "pickforge-lab setup lab-user" below).
  it.skipIf(process.platform !== "linux")(
    "fails closed when --create-lab-user lacks --yes in a non-interactive session",
    async () => {
    const sudoLog = path.join(tmpDir, "sudo.log");
    const env = makeEnv(tmpDir, {
      graphicalSudo: true,
      bins: { sudo: `printf '%s\\n' "$*" >> ${sudoLog}\nexit 0` },
    });
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    const result = await runCli(
      ["init", "--profile", "generic", "--create-lab-user", "--json"],
      env,
      projectDir,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.ok).toBe(false);
    expect(report.status).toBe("cancelled");
    expect((report.errors as string[]).join("\n")).toContain("--yes");
    expect(fs.existsSync(sudoLog)).toBe(false);
    expect(fs.existsSync(path.join(projectDir, ".picklab"))).toBe(false);
    expect(fs.existsSync(env.PICKFORGE_HOME!)).toBe(false);
  });

  it("fails closed when --create-avd lacks --yes in a non-interactive session", async () => {
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"), { images: [IMAGE] });
    const env = makeEnv(tmpDir, { sdk });
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    const result = await runCli(
      ["init", "--profile", "generic", "--create-avd", "--json"],
      env,
      projectDir,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect((report.errors as string[]).join("\n")).toContain("--yes");
    expect(fs.existsSync(path.join(sdk, "avdmanager.log"))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, ".picklab"))).toBe(false);
    expect(fs.existsSync(env.PICKFORGE_HOME!)).toBe(false);
  });

  it("initializes flutter-desktop without planning lab-user sudo steps", async () => {
    const sudoLog = path.join(tmpDir, "sudo.log");
    const env = makeEnv(tmpDir, {
      bins: {
        Xvfb: "exit 0",
        xdotool: "exit 0",
        import: "exit 0",
        sudo: `printf '%s\\n' "$*" >> ${sudoLog}\nexit 0`,
      },
    });
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);

    const result = await runCli(
      ["init", "--profile", "flutter-desktop", "--yes", "--json"],
      env,
      projectDir,
    );

    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.ok).toBe(true);
    expect((report.checks as Array<{ id: string }>).map((check) => check.id))
      .not.toContain("lab-user");
    expect((report.plan as Array<{ id: string }>).map((step) => step.id)).toEqual(
      ["project-config", "pickforge-home"],
    );
    expect(fs.existsSync(sudoLog)).toBe(false);
  });

  it("prints a recovery hint when init fails after writing project config", async () => {
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"), { images: [IMAGE] });
    writeScript(
      path.join(sdk, "cmdline-tools", "latest", "bin", "avdmanager"),
      "echo avdmanager boom >&2\nexit 7",
    );
    const env = makeEnv(tmpDir, { sdk });
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);

    const result = await runCli(
      ["init", "--profile", "android", "--yes", "--create-avd", "--json"],
      env,
      projectDir,
    );

    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect((report.errors as string[]).join("\n")).toContain(
      "Project config was written",
    );
    expect((report.errors as string[]).join("\n")).toContain("pickforge-lab init");
    expect((report.errors as string[]).join("\n")).toContain("pickforge-lab doctor");
    expect(
      fs.existsSync(path.join(projectDir, ".picklab", "config.json")),
    ).toBe(true);
  });

  it("fails closed without side effects when sudo is unavailable", async () => {
    const env = makeEnv(tmpDir, {
      bins: { Xvfb: "exit 0", xdotool: "exit 0", import: "exit 0" },
    });
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    const result = await runCli(
      [
        "init",
        "--profile",
        "flutter-desktop",
        "--yes",
        "--create-lab-user",
        "--json",
      ],
      env,
      projectDir,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.status).toBe("failed");
    expect((report.errors as string[]).join("\n")).toContain("sudo not found");
    expect((report.plan as Array<{ id: string }>).map((step) => step.id)).toEqual(
      ["project-config", "pickforge-home"],
    );
    expect(fs.existsSync(path.join(projectDir, ".picklab"))).toBe(false);
    expect(fs.existsSync(env.PICKFORGE_HOME!)).toBe(false);
  });

  it("reports an unrelated planning error and missing privilege support", async () => {
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"));
    const env = makeEnv(tmpDir, { sdk });
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    const result = await runCli(
      [
        "init",
        "--profile",
        "generic",
        "--create-avd",
        "--create-lab-user",
        "--yes",
        "--json",
      ],
      env,
      projectDir,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.errors[0]).toContain("sdkmanager");
    expect(report.errors[1]).toContain("sudo not found");
    expect(fs.existsSync(path.join(projectDir, ".picklab"))).toBe(false);
    expect(fs.existsSync(env.PICKFORGE_HOME!)).toBe(false);
  });

  it("provisions the AVD via avdmanager and persists configs", async () => {
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"), { images: [IMAGE] });
    const env = makeEnv(tmpDir, { sdk });
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    const result = await runCli(
      ["init", "--profile", "android", "--yes", "--create-avd", "--json"],
      env,
      projectDir,
    );
    expect(result.code).toBe(0);
    const log = fs.readFileSync(path.join(sdk, "avdmanager.log"), "utf8");
    expect(log.trim()).toBe(`create avd -n pickforge-avd -k ${IMAGE}`);
    const projectConfig = JSON.parse(
      fs.readFileSync(path.join(projectDir, ".picklab", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(projectConfig).toEqual({ profile: "android" });
    const globalConfig = JSON.parse(
      fs.readFileSync(path.join(env.PICKFORGE_HOME!, "config.json"), "utf8"),
    ) as Record<string, any>;
    expect(globalConfig.android.avdName).toBe("pickforge-avd");
  });

});

describe("pickforge-lab setup lab-user", () => {
  // Graphical sudo is Linux-only (locked v1 contract): resolveAskpassCapability
  // gates on process.platform before even looking at DISPLAY/SUDO_ASKPASS, so
  // any test that needs the "available" happy path to actually route a step
  // through sudo can only run for real on Linux. These skip harmlessly on
  // other dev platforms and run in full on Linux CI.
  it.skipIf(process.platform !== "linux")(
    "prints the provisioning plan in --dry-run without running sudo",
    async () => {
    const sudoLog = path.join(tmpDir, "sudo.log");
    const env = makeEnv(tmpDir, {
      graphicalSudo: true,
      bins: { sudo: `printf '%s\\n' "$*" >> ${sudoLog}\nexit 0` },
    });
    const result = await runCli(
      ["setup", "lab-user", "--dry-run", "--yes", "--json"],
      env,
      tmpDir,
    );
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.ok).toBe(true);
    const ids = (report.plan as Array<{ id: string }>).map((step) => step.id);
    expect(ids).toEqual([
      "useradd",
      "mkdir-home",
      "chown-home",
      "chmod-home",
      "persist-lab-user",
    ]);
    expect((report.plan as Array<any>)[0].command.args).toEqual([
      "-A",
      "useradd",
      "-r",
      "-M",
      "-s",
      "/usr/sbin/nologin",
      "pickforge-lab",
    ]);
    expect(fs.existsSync(sudoLog)).toBe(false);
  });

  // Linux-only (see rationale above).
  it.skipIf(process.platform !== "linux")(
    "fails closed without --yes in a non-interactive session",
    async () => {
    const env = makeEnv(tmpDir, {
      graphicalSudo: true,
      bins: { sudo: "exit 0" },
    });
    const result = await runCli(["setup", "lab-user", "--json"], env, tmpDir);
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect((report.errors as string[]).join("\n")).toContain("--yes");
    expect((report.plan as Array<any>)[0].command.args).toEqual([
      "-A",
      "useradd",
      "-r",
      "-M",
      "-s",
      "/usr/sbin/nologin",
      "pickforge-lab",
    ]);
  });

  it("fails closed with an actionable manual fallback when no graphical session is available", async () => {
    const sudoLog = path.join(tmpDir, "sudo.log");
    const env = makeEnv(tmpDir, {
      bins: { sudo: `printf '%s\\n' "$*" >> ${sudoLog}\nexit 0` },
    });
    const result = await runCli(
      ["setup", "lab-user", "--yes", "--json"],
      env,
      tmpDir,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    const errors = (report.errors as string[]).join("\n");
    // See the equivalent "pickforge-lab init" test above for why this branches.
    expect(errors).toContain(
      process.platform === "linux"
        ? "No graphical session detected"
        : "only supported on Linux",
    );
    expect(errors).toContain(
      "Run it yourself in a terminal: sudo useradd -r -M -s /usr/sbin/nologin pickforge-lab",
    );
    expect(fs.existsSync(sudoLog)).toBe(false);
  });

  // Linux-only (see rationale above).
  it.skipIf(process.platform !== "linux")(
    "runs each provisioning step through sudo and persists the config",
    async () => {
    const sudoLog = path.join(tmpDir, "sudo.log");
    const env = makeEnv(tmpDir, {
      graphicalSudo: true,
      bins: { sudo: `printf '%s\\n' "$*" >> ${sudoLog}\nexit 0` },
    });
    const result = await runCli(
      ["setup", "lab-user", "--yes", "--json", "--name", "pickforge-lab"],
      env,
      tmpDir,
    );
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.status).toBe("completed");
    const lines = fs
      .readFileSync(sudoLog, "utf8")
      .trim()
      .split("\n");
    expect(lines).toEqual([
      "-A useradd -r -M -s /usr/sbin/nologin pickforge-lab",
      "-A mkdir -p /var/lib/pickforge/lab-home",
      "-A chown pickforge-lab:pickforge-lab /var/lib/pickforge/lab-home",
      "-A chmod 750 /var/lib/pickforge/lab-home",
    ]);
    const globalConfig = JSON.parse(
      fs.readFileSync(path.join(env.PICKFORGE_HOME!, "config.json"), "utf8"),
    ) as Record<string, any>;
    expect(globalConfig.labUser).toEqual({
      name: "pickforge-lab",
      home: "/var/lib/pickforge/lab-home",
    });
  });

  // Linux-only (see rationale above).
  it.skipIf(process.platform !== "linux")(
    "returns redacted partial results when a privileged step fails",
    async () => {
    const sudoLog = path.join(tmpDir, "sudo.log");
    const env = makeEnv(tmpDir, {
      graphicalSudo: true,
      bins: {
        sudo:
          `printf '%s\\n' "$*" >> ${sudoLog}\n` +
          `if [ "$2" = "chmod" ]; then ` +
          `echo 'API_TOKEN=planted-secret' >&2; exit 7; fi\nexit 0`,
      },
    });
    const result = await runCli(
      ["setup", "lab-user", "--yes", "--json"],
      env,
      tmpDir,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    // This step fails without a "sudo:"-prefixed diagnostic, so it's a
    // generic step failure, not a sudo cancellation/denial.
    expect(report.status).toBe("failed");
    expect(
      (report.results as Array<{ id: string; ok: boolean }>).map((step) => [
        step.id,
        step.ok,
      ]),
    ).toEqual([
      ["useradd", true],
      ["mkdir-home", true],
      ["chown-home", true],
      ["chmod-home", false],
    ]);
    expect(JSON.stringify(report)).toContain("API_TOKEN=[REDACTED]");
    expect(JSON.stringify(report)).not.toContain("planted-secret");
    expect(fs.existsSync(path.join(env.PICKFORGE_HOME!, "config.json"))).toBe(
      false,
    );
  });

});

describe("pickforge-lab setup android", () => {
  it("reports the detected toolchain without --create-avd", async () => {
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"), { images: [IMAGE] });
    const env = makeEnv(tmpDir, { sdk });
    const result = await runCli(["setup", "android", "--json"], env, tmpDir);
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.sdkRoot).toBe(sdk);
    expect(report.tools.avdmanager).toBe(
      path.join(sdk, "cmdline-tools", "latest", "bin", "avdmanager"),
    );
    expect(report.systemImages).toEqual([IMAGE]);
    expect(report.avdExists).toBe(false);
    expect(report.plan).toEqual([]);
  });

  it("prints the creation plan in --dry-run without invoking avdmanager", async () => {
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"), { images: [IMAGE] });
    const env = makeEnv(tmpDir, { sdk });
    const result = await runCli(
      ["setup", "android", "--create-avd", "--dry-run", "--yes", "--json"],
      env,
      tmpDir,
    );
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(
      (report.plan as Array<{ id: string }>).map((step) => step.id),
    ).toEqual(["create-avd", "persist-avd"]);
    expect(fs.existsSync(path.join(sdk, "avdmanager.log"))).toBe(false);
  });

  it("fails closed without --yes in a non-interactive session", async () => {
    const sdk = makeFakeSdk(path.join(tmpDir, "sdk"), { images: [IMAGE] });
    const env = makeEnv(tmpDir, { sdk });
    const result = await runCli(
      ["setup", "android", "--create-avd", "--json"],
      env,
      tmpDir,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect((report.errors as string[]).join("\n")).toContain("--yes");
  });
});
