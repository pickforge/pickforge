import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureCliBuilt } from "./build-once.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const cliPackageDir = path.join(repoRoot, "packages", "cli");
const installScript = path.join(repoRoot, "scripts", "install.sh");
const cliVersion = (
  JSON.parse(
    fs.readFileSync(path.join(cliPackageDir, "package.json"), "utf8"),
  ) as { version: string }
).version;

const NETWORK_TIMEOUT = 300_000;
// Cleanup removes an npm cache and several installs, which can take over 10 s
// on a loaded runner.
const CLEANUP_TIMEOUT = 120_000;

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(
  command: string,
  args: string[],
  opts: { cwd?: string; env: Record<string, string> },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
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

function describeFailure(result: ExecResult): string {
  return `exit=${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

/** Writes `<file>` and `<file>.sha256`. */
function writeAsset(file: string, contents: string): void {
  writeExecutable(file, contents);
  const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  fs.writeFileSync(`${file}.sha256`, `${hash}  ${path.basename(file)}\n`);
}

/** A script that prints `line` for `--version`, and fails otherwise. */
function versionScript(line: string): string {
  return [
    "#!/bin/sh",
    "if [ \"${1:-}\" = \"--version\" ]; then",
    `  printf '%s\\n' '${line}'`,
    "  exit 0",
    "fi",
    "exit 1",
  ].join("\n");
}

/** The Rust assets of a release: each `brontes-*` asset and its `pickforge-*` twin. */
function writeRelease(releaseDir: string, version: string): void {
  for (const prefix of ["brontes", "pickforge"]) {
    writeAsset(path.join(releaseDir, `${prefix}-linux-x86_64`), versionScript(`pickforge ${version}`));
    writeAsset(path.join(releaseDir, `${prefix}-macos-arm64`), versionScript(`pickforge ${version}`));
    writeAsset(
      path.join(releaseDir, `${prefix}-viewer-linux-x86_64`),
      versionScript(`pickforge-viewer ${version}`),
    );
  }
}

let suiteDir: string;
let tarball: string;
let npmCache: string;
let releaseBaseUrl: string;
// A minisign that accepts every signature, first on the PATH of npm and bun installs.
let signerBin: string;

function makeCase(name: string): { home: string; dir: string } {
  const dir = path.join(suiteDir, name);
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  return { home, dir };
}

function writeExecutable(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    contents.endsWith("\n") ? contents : `${contents}\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(file, 0o755);
}

function baseEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    PICKFORGE_HOME: path.join(home, ".pickforge", "lab"),
    PICKFORGE_INSTALL_RELEASE_BASE_URL: releaseBaseUrl,
    PATH: process.env.PATH ?? "",
    npm_config_cache: npmCache,
    npm_config_prefer_offline: "true",
    ...extra,
  };
  env.PATH = [signerBin, env.PATH].join(path.delimiter);
  return env;
}

/** Writes update.json of `version` for the assets in `releaseDir`, and a signature unless `signed` is false. */
function writeManifest(releaseDir: string, version: string, signed = true): void {
  const manifest = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "update-manifest.mjs"), releaseDir, version],
    { encoding: "utf8" },
  );
  expect(manifest.status, manifest.stderr).toBe(0);
  if (signed) {
    fs.writeFileSync(path.join(releaseDir, "update.json.minisig"), "signature\n");
  }
}

function hasBun(): boolean {
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .some((dir) => {
      try {
        fs.accessSync(path.join(dir, "bun"), fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

beforeAll(async () => {
  await ensureCliBuilt();
  suiteDir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-installer-"));
  npmCache = path.join(suiteDir, "npm-cache");
  fs.mkdirSync(npmCache, { recursive: true });

  const releaseDir = path.join(suiteDir, "release");
  writeRelease(releaseDir, cliVersion);
  writeManifest(releaseDir, cliVersion);
  releaseBaseUrl = pathToFileURL(releaseDir).href;
  signerBin = path.join(suiteDir, "signer-bin");
  writeExecutable(path.join(signerBin, "minisign"), "#!/bin/sh\nexit 0\n");

  const packDir = path.join(suiteDir, "pack");
  fs.mkdirSync(packDir, { recursive: true });
  const packed = await run(
    "npm",
    ["pack", "--pack-destination", packDir, "--json"],
    { cwd: cliPackageDir, env: baseEnv(path.join(suiteDir, "pack-home")) },
  );
  if (packed.code !== 0) {
    throw new Error(`npm pack failed: ${describeFailure(packed)}`);
  }
  const [entry] = JSON.parse(packed.stdout) as Array<{ filename: string }>;
  tarball = path.join(packDir, entry.filename);
  if (!fs.existsSync(tarball)) {
    throw new Error(`packed tarball not found at ${tarball}`);
  }
}, NETWORK_TIMEOUT);

afterAll(() => {
  fs.rmSync(suiteDir, { recursive: true, force: true });
}, CLEANUP_TIMEOUT);

describe("install.sh", () => {
  it(
    "installs from a tarball with npm into a user prefix and verifies the binary",
    async () => {
      const { home, dir } = makeCase("sh-npm");
      const prefix = path.join(dir, "prefix");
      const env = baseEnv(home, {
        PICKFORGE_INSTALL_FROM_TARBALL: tarball,
        PICKFORGE_INSTALL_RUNTIME: "npm",
        npm_config_prefix: prefix,
      });
      const result = await run("sh", [installScript], { cwd: dir, env });
      expect(result.code, describeFailure(result)).toBe(0);
      expect(result.stdout).toContain(`update.json of ${cliVersion} has a valid signature.`);
      expect(result.stdout).toContain(
        `brontes-lab ${cliVersion} and brontes-mcp installed.`,
      );
      expect(result.stdout).toContain(`brontes ${cliVersion} installed at`);
      expect(result.stdout).toContain("brontes-lab agents install");
      expect(result.stdout).toContain("brontes doctor");
      expect(result.stderr).toContain(
        "PICKFORGE_INSTALL_RUNTIME is deprecated; use BRONTES_INSTALL_RUNTIME instead",
      );
      for (const name of ["brontes", "brontes-viewer", "brontes-lab", "brontes-mcp"]) {
        expect(fs.existsSync(path.join(prefix, "bin", name)), name).toBe(true);
      }
      const viewerVersion = await run(path.join(prefix, "bin", "pickforge-viewer"), ["--version"], { env: baseEnv(home) });
      expect(viewerVersion.code, describeFailure(viewerVersion)).toBe(0);
      expect(viewerVersion.stdout.trim()).toBe(`pickforge-viewer ${cliVersion}`);

      const binary = path.join(prefix, "bin", "pickforge-lab");
      const version = await run(binary, ["--version"], { env: baseEnv(home) });
      expect(version.code, describeFailure(version)).toBe(0);
      expect(version.stdout.trim()).toBe(cliVersion);
      const rustVersion = await run(
        path.join(prefix, "bin", "pickforge"),
        ["--version"],
        { env: baseEnv(home) },
      );
      expect(rustVersion.code, describeFailure(rustVersion)).toBe(0);
      expect(rustVersion.stdout.trim()).toBe(`pickforge ${cliVersion}`);
    },
    NETWORK_TIMEOUT,
  );

  it(
    "rejects a Rust binary whose checksum does not match",
    async () => {
      const { home, dir } = makeCase("sh-bad-checksum");
      const prefix = path.join(dir, "prefix");
      const badReleaseDir = path.join(dir, "release");
      const rustAsset = path.join(badReleaseDir, "brontes-linux-x86_64");
      fs.mkdirSync(badReleaseDir, { recursive: true });
      fs.copyFileSync(
        path.join(fileURLToPath(releaseBaseUrl), "brontes-linux-x86_64"),
        rustAsset,
      );
      fs.writeFileSync(`${rustAsset}.sha256`, `${"0".repeat(64)}  brontes-linux-x86_64\n`);
      for (const name of ["update.json", "update.json.minisig"]) {
        fs.copyFileSync(path.join(fileURLToPath(releaseBaseUrl), name), path.join(badReleaseDir, name));
      }

      const result = await run("sh", [installScript], {
        cwd: dir,
        env: baseEnv(home, {
          PICKFORGE_INSTALL_FROM_TARBALL: tarball,
          PICKFORGE_INSTALL_RUNTIME: "npm",
          PICKFORGE_INSTALL_RELEASE_BASE_URL: pathToFileURL(badReleaseDir).href,
          npm_config_prefix: prefix,
        }),
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("checksum verification failed");
      expect(fs.existsSync(path.join(prefix, "bin", "brontes-lab"))).toBe(true);
      expect(fs.existsSync(path.join(prefix, "bin", "brontes"))).toBe(false);
      expect(fs.existsSync(path.join(prefix, "bin", "pickforge"))).toBe(false);
    },
    NETWORK_TIMEOUT,
  );

  it.each(["checksum", "version"])("rejects a viewer with a bad %s", async (failure) => {
    const { home, dir } = makeCase(`viewer-bad-${failure}`);
    const prefix = path.join(dir, "prefix");
    const assets = path.join(dir, "release");
    fs.cpSync(fileURLToPath(releaseBaseUrl), assets, { recursive: true });
    const viewer = path.join(assets, "brontes-viewer-linux-x86_64");
    if (failure === "version") writeExecutable(viewer, "#!/bin/sh\nprintf '%s\\n' 'pickforge-viewer 0.0.0'\n");
    const hash = failure === "checksum" ? "0".repeat(64) : createHash("sha256").update(fs.readFileSync(viewer)).digest("hex");
    fs.writeFileSync(`${viewer}.sha256`, `${hash}  brontes-viewer-linux-x86_64\n`);
    if (failure === "version") {
      // update.json names these bytes, so the version check is what fails.
      fs.copyFileSync(viewer, path.join(assets, "pickforge-viewer-linux-x86_64"));
      fs.copyFileSync(`${viewer}.sha256`, path.join(assets, "pickforge-viewer-linux-x86_64.sha256"));
      writeManifest(assets, cliVersion);
    }
    const result = await run("sh", [installScript], { cwd: dir, env: baseEnv(home, {
      PICKFORGE_INSTALL_FROM_TARBALL: tarball, PICKFORGE_INSTALL_RUNTIME: "npm",
      PICKFORGE_INSTALL_RELEASE_BASE_URL: pathToFileURL(assets).href, npm_config_prefix: prefix,
    }) });
    expect(result.code, describeFailure(result)).toBe(1);
    expect(result.stderr).toContain(failure === "checksum" ? "checksum verification failed" : "downloaded viewer reported");
    expect(fs.existsSync(path.join(prefix, "bin", "brontes-viewer"))).toBe(false);
    expect(fs.existsSync(path.join(prefix, "bin", "pickforge-viewer"))).toBe(false);
    expect(fs.existsSync(path.join(prefix, "bin", "brontes"))).toBe(true);
  }, NETWORK_TIMEOUT);

  it(
    "refuses unsupported Rust targets after installing the TypeScript commands",
    async () => {
      const { home, dir } = makeCase("sh-unsupported-target");
      const prefix = path.join(dir, "prefix");
      const fakeBin = path.join(dir, "bin");
      writeExecutable(
        path.join(fakeBin, "uname"),
        [
          "#!/bin/sh",
          "if [ \"${1:-}\" = \"-s\" ]; then printf '%s\\n' Plan9; else printf '%s\\n' wasm64; fi",
        ].join("\n"),
      );

      const result = await run("/bin/sh", [installScript], {
        cwd: dir,
        env: baseEnv(home, {
          PATH: [fakeBin, process.env.PATH ?? ""].join(path.delimiter),
          PICKFORGE_INSTALL_FROM_TARBALL: tarball,
          PICKFORGE_INSTALL_RUNTIME: "npm",
          npm_config_prefix: prefix,
        }),
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("not available for Plan9 wasm64");
      expect(result.stderr).toContain(
        "brontes-lab and brontes-mcp were installed and still work",
      );
      expect(fs.existsSync(path.join(prefix, "bin", "brontes-lab"))).toBe(true);
      expect(fs.existsSync(path.join(prefix, "bin", "brontes"))).toBe(false);
    },
    NETWORK_TIMEOUT,
  );

  it("fails before installing when bun is present without Node.js", async () => {
    const { home, dir } = makeCase("sh-bun-no-node");
    const fakeBin = path.join(dir, "bin");
    const bunCalled = path.join(dir, "bun-called");
    writeExecutable(
      path.join(fakeBin, "bun"),
      [
        "#!/bin/sh",
        "printf '%s\\n' called >\"${FAKE_BUN_CALLED}\"",
        "exit 0",
      ].join("\n"),
    );

    const result = await run("/bin/sh", [installScript], {
      cwd: dir,
      env: baseEnv(home, {
        PATH: fakeBin,
        PICKFORGE_INSTALL_FROM_TARBALL: tarball,
        FAKE_BUN_CALLED: bunCalled,
      }),
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Brontes needs Node.js ^20.19, ^22.12, or >=23");
    expect(result.stderr).toContain("Install a supported Node.js version");
    expect(result.stdout).not.toContain("Installing");
    expect(fs.existsSync(bunCalled)).toBe(false);
  });

  it.each(["20.18.9", "21.9.0", "22.11.9"])(
    "rejects unsupported Node.js %s before installing",
    async (version) => {
      const { home, dir } = makeCase(`sh-node-reject-${version}`);
      const fakeBin = path.join(dir, "bin");
      const bunCalled = path.join(dir, "bun-called");
      writeExecutable(
        path.join(fakeBin, "node"),
        ["#!/bin/sh", `printf '%s\\n' v${version}`].join("\n"),
      );
      writeExecutable(
        path.join(fakeBin, "bun"),
        [
          "#!/bin/sh",
          "printf '%s\\n' called >\"${FAKE_BUN_CALLED}\"",
          "exit 0",
        ].join("\n"),
      );
      const result = await run("/bin/sh", [installScript], {
        cwd: dir,
        env: baseEnv(home, {
          PATH: [fakeBin, "/usr/bin", "/bin"].join(path.delimiter),
          PICKFORGE_INSTALL_FROM_TARBALL: tarball,
          FAKE_BUN_CALLED: bunCalled,
        }),
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        `Brontes needs Node.js ^20.19, ^22.12, or >=23 (found v${version})`,
      );
      expect(fs.existsSync(bunCalled)).toBe(false);
    },
  );

  it.each(["20.19.0", "22.12.0", "23.0.0"])(
    "accepts the supported Node.js boundary %s",
    async (version) => {
      const { home, dir } = makeCase(`sh-node-accept-${version}`);
      const fakeBin = path.join(dir, "bin");
      writeExecutable(
        path.join(fakeBin, "node"),
        ["#!/bin/sh", `printf '%s\\n' v${version}`].join("\n"),
      );
      const result = await run("/bin/sh", [installScript], {
        cwd: dir,
        env: baseEnv(home, {
          PATH: [fakeBin, "/usr/bin", "/bin"].join(path.delimiter),
          PICKFORGE_INSTALL_FROM_TARBALL: tarball,
          PICKFORGE_INSTALL_RUNTIME: "invalid",
        }),
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        'unsupported BRONTES_INSTALL_RUNTIME "invalid"',
      );
      expect(result.stderr).not.toContain("Brontes needs Node.js");
    },
  );

  it("uses bun pm bin -g to verify installs in a custom global bin dir", async () => {
    const { home, dir } = makeCase("sh-bun-custom-bin");
    const fakeBin = path.join(dir, "bin");
    const customBin = path.join(dir, "custom-bin");
    const bunInstall = path.join(dir, "fallback-bun");
    const bunLog = path.join(dir, "bun.log");
    writeExecutable(
      path.join(fakeBin, "node"),
      ["#!/bin/sh", "printf '%s\\n' v20.19.0"].join("\n"),
    );
    writeExecutable(
      path.join(fakeBin, "bun"),
      [
        "#!/bin/sh",
        "set -eu",
        "printf '%s\\n' \"$*\" >>\"${FAKE_BUN_LOG}\"",
        "if [ \"${1:-}\" = \"pm\" ] && [ \"${2:-}\" = \"bin\" ] && [ \"${3:-}\" = \"-g\" ]; then",
        "  printf '  %s  \\n' \"${FAKE_BUN_GLOBAL_BIN}\"",
        "  exit 0",
        "fi",
        "if [ \"${1:-}\" = \"add\" ] && [ \"${2:-}\" = \"--global\" ]; then",
        "  mkdir -p \"${FAKE_BUN_GLOBAL_BIN}\"",
        "  cat >\"${FAKE_BUN_GLOBAL_BIN}/brontes-lab\" <<'PICKFORGE_FAKE_BIN'",
        "#!/bin/sh",
        "if [ \"${1:-}\" = \"--version\" ]; then",
        "  printf '%s\\n' \"${FAKE_PICKFORGE_VERSION}\"",
        "  exit 0",
        "fi",
        "exit 1",
        "PICKFORGE_FAKE_BIN",
        "  chmod +x \"${FAKE_BUN_GLOBAL_BIN}/brontes-lab\"",
        "  cp \"${FAKE_BUN_GLOBAL_BIN}/brontes-lab\" \"${FAKE_BUN_GLOBAL_BIN}/brontes-mcp\"",
        "  exit 0",
        "fi",
        "exit 64",
      ].join("\n"),
    );

    const result = await run("/bin/sh", [installScript], {
      cwd: dir,
      env: baseEnv(home, {
        PATH: [fakeBin, "/usr/bin", "/bin"].join(path.delimiter),
        PICKFORGE_INSTALL_FROM_TARBALL: tarball,
        PICKFORGE_INSTALL_RUNTIME: "bun",
        BUN_INSTALL: bunInstall,
        FAKE_BUN_GLOBAL_BIN: customBin,
        FAKE_BUN_LOG: bunLog,
        FAKE_PICKFORGE_VERSION: cliVersion,
      }),
    });

    expect(result.code, describeFailure(result)).toBe(0);
    expect(result.stdout).toContain(
      `brontes-lab ${cliVersion} and brontes-mcp installed.`,
    );
    expect(result.stdout).toContain(`note: ${customBin} is not on your PATH`);
    expect(fs.existsSync(path.join(customBin, "brontes-lab"))).toBe(true);
    expect(fs.existsSync(path.join(bunInstall, "bin", "brontes-lab"))).toBe(false);
    const log = fs.readFileSync(bunLog, "utf8");
    expect(log).toContain(`add --global ${tarball}`);
    expect(log).toContain("pm bin -g");
  });

  it.runIf(hasBun())(
    "installs from a tarball with bun into an isolated BUN_INSTALL",
    async () => {
      const { home, dir } = makeCase("sh-bun");
      const bunInstall = path.join(dir, "bun");
      const env = baseEnv(home, {
        PICKFORGE_INSTALL_FROM_TARBALL: tarball,
        PICKFORGE_INSTALL_RUNTIME: "bun",
        BUN_INSTALL: bunInstall,
      });
      const result = await run("sh", [installScript], { cwd: dir, env });
      expect(result.code, describeFailure(result)).toBe(0);
      expect(result.stdout).toContain(
        `brontes-lab ${cliVersion} and brontes-mcp installed.`,
      );

      const version = await run(
        path.join(bunInstall, "bin", "brontes-lab"),
        ["--version"],
        { env: baseEnv(home) },
      );
      expect(version.code, describeFailure(version)).toBe(0);
      expect(version.stdout.trim()).toBe(cliVersion);
    },
    NETWORK_TIMEOUT,
  );

  it("fails closed before npm runs when a required signature is missing", async () => {
    const { home, dir } = makeCase("sh-npm-unsigned");
    const prefix = path.join(dir, "prefix");
    const release = path.join(dir, "release");
    writeRelease(release, cliVersion);
    writeManifest(release, cliVersion, false);
    const result = await run("sh", [installScript], {
      cwd: dir,
      env: baseEnv(home, {
        BRONTES_INSTALL_FROM_TARBALL: tarball,
        BRONTES_INSTALL_RUNTIME: "npm",
        BRONTES_INSTALL_REQUIRE_SIGNATURE: "1",
        BRONTES_INSTALL_RELEASE_BASE_URL: pathToFileURL(release).href,
        npm_config_prefix: prefix,
      }),
    });
    expect(result.code, describeFailure(result)).toBe(1);
    expect(result.stderr).toContain("update.json.minisig is missing, and a signature is required");
    expect(result.stdout).not.toContain("Installing");
    expect(fs.existsSync(prefix)).toBe(false);
  });

  it("fails closed when the tarball override points nowhere", async () => {
    const { home, dir } = makeCase("sh-missing-tarball");
    const result = await run("sh", [installScript], {
      cwd: dir,
      env: baseEnv(home, {
        PICKFORGE_INSTALL_FROM_TARBALL: path.join(dir, "nope.tgz"),
      }),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("missing file");
  });
});

const BUNDLE = "brontes-bundle-linux-x86_64.tar.gz";
// What install.sh runs in a standalone install. No JavaScript runtime and no minisign.
const INSTALL_TOOLS = [
  "awk", "basename", "cat", "chmod", "cp", "curl", "cut", "dirname", "env", "grep", "gzip", "head",
  "ln", "mkdir", "mktemp", "mv", "rm", "sed", "sh", "sha256sum", "tar", "tr", "uname", "wc",
];

/** A folder with links to `INSTALL_TOOLS` and nothing else, to be the whole PATH. */
function toolDir(dir: string): string {
  const tools = path.join(dir, "tools");
  fs.mkdirSync(tools, { recursive: true });
  for (const tool of INSTALL_TOOLS) {
    const found = ["/usr/bin", "/bin"].map((bin) => path.join(bin, tool)).find((file) => fs.existsSync(file));
    if (found === undefined) throw new Error(`${tool} is not in /usr/bin or /bin`);
    fs.symlinkSync(found, path.join(tools, tool));
  }
  return tools;
}

/**
 * A release folder of `version` with update.json from update-manifest.mjs and
 * a bundle whose commands are shell scripts. `lab` is what its brontes-lab prints.
 */
function writeBundleRelease(releaseDir: string, version: string, lab = version): void {
  writeRelease(releaseDir, version);
  const work = fs.mkdtempSync(path.join(suiteDir, "bundle-"));
  const bin = path.join(work, "brontes", "bin");
  fs.mkdirSync(path.join(work, "brontes", "app"), { recursive: true });
  fs.writeFileSync(
    path.join(work, "brontes", "brontes-bundle.json"),
    `${JSON.stringify({ format: 1, name: "brontes-bundle", version, target: "linux-x86_64" }, null, 2)}\n`,
  );
  writeExecutable(path.join(bin, "brontes"), versionScript(`pickforge ${version}`));
  writeExecutable(path.join(bin, "brontes-viewer"), versionScript(`pickforge-viewer ${version}`));
  writeExecutable(path.join(bin, "brontes-lab"), versionScript(lab));
  writeExecutable(path.join(bin, "brontes-mcp"), versionScript(version));
  for (const name of ["brontes", "brontes-viewer", "brontes-lab", "brontes-mcp"]) {
    fs.symlinkSync(name, path.join(bin, name.replace(/^brontes/, "pickforge")));
  }
  const archive = path.join(releaseDir, BUNDLE);
  expect(spawnSync("tar", ["-czf", archive, "-C", work, "brontes"]).status).toBe(0);
  const hash = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  fs.writeFileSync(`${archive}.sha256`, `${hash}  ${BUNDLE}\n`);
  const manifest = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "update-manifest.mjs"), releaseDir, version, "--require-bundle"],
    { encoding: "utf8" },
  );
  expect(manifest.status, manifest.stderr).toBe(0);
}

/** A fake command that records its arguments and exits with `code`. */
function recorder(file: string, log: string, code: number): void {
  writeExecutable(file, `#!/bin/sh\nprintf '%s\\n' "$*" >>"${log}"\nexit ${code}\n`);
}

describe("install.sh standalone install", () => {
  function standalone(name: string, version = "1.2.3") {
    const { home, dir } = makeCase(name);
    const release = path.join(dir, "release");
    writeBundleRelease(release, version);
    const prefix = path.join(dir, "prefix");
    const tools = toolDir(dir);
    const env = (extra: Record<string, string> = {}): Record<string, string> => ({
      HOME: home,
      PATH: tools,
      BRONTES_INSTALL_DIR: prefix,
      BRONTES_INSTALL_RELEASE_BASE_URL: pathToFileURL(release).href,
      ...extra,
    });
    const install = (extra: Record<string, string> = {}) => run("/bin/sh", [installScript], { cwd: dir, env: env(extra) });
    const marker = (): string =>
      (JSON.parse(fs.readFileSync(path.join(prefix, "lib", "brontes", "brontes-bundle.json"), "utf8")) as { version: string }).version;
    const reported = async (command: string): Promise<string> =>
      (await run(path.join(prefix, "bin", command), ["--version"], { env: env() })).stdout.trim();
    const leftovers = (): string[] =>
      fs.readdirSync(path.join(prefix, "lib")).filter((entry) => entry !== "brontes");
    return { dir, release, prefix, tools, env, install, marker, reported, leftovers };
  }

  it("installs the bundle with no JavaScript runtime on PATH, and replaces it in place", async () => {
    const { dir, release, prefix, tools, install, marker, reported, leftovers } = standalone("bundle-install");

    const first = await install();
    expect(first.code, describeFailure(first)).toBe(0);
    expect(first.stderr).toContain("note: install minisign to check the signature of update.json");
    expect(first.stdout).toContain("Brontes 1.2.3 installed");
    expect(first.stdout).toContain(`note: ${path.join(prefix, "bin")} is not on your PATH`);
    expect(marker()).toBe("1.2.3");
    for (const name of ["brontes", "brontes-viewer", "brontes-lab", "brontes-mcp", "pickforge", "pickforge-viewer", "pickforge-lab", "pickforge-mcp"]) {
      expect(fs.readlinkSync(path.join(prefix, "bin", name))).toBe(`../lib/brontes/bin/${name}`);
    }
    expect(await reported("brontes-lab")).toBe("1.2.3");
    expect(await reported("pickforge")).toBe("pickforge 1.2.3");

    // A newer release over the old install, through the legacy names.
    fs.rmSync(release, { recursive: true });
    writeBundleRelease(release, "1.3.0");
    const legacy = await run("/bin/sh", [installScript], {
      cwd: dir,
      env: {
        HOME: path.join(dir, "home"),
        PATH: tools,
        PICKFORGE_INSTALL_DIR: prefix,
        PICKLAB_INSTALL_RELEASE_BASE_URL: pathToFileURL(release).href,
      },
    });
    expect(legacy.code, describeFailure(legacy)).toBe(0);
    expect(legacy.stderr).toContain("PICKFORGE_INSTALL_DIR is deprecated; use BRONTES_INSTALL_DIR instead");
    expect(legacy.stderr).toContain("PICKLAB_INSTALL_RELEASE_BASE_URL is deprecated");
    expect(marker()).toBe("1.3.0");
    expect(await reported("brontes-lab")).toBe("1.3.0");
    expect(leftovers()).toEqual([]);
  });

  it.each([
    ["the bundle does not match update.json", "does not match update.json"],
    ["the new brontes-lab does not start", 'downloaded brontes-lab reported "broken"; expected "1.3.0"'],
    ["the signature is required but minisign is missing", "minisign is not installed, and a signature is required"],
  ])("leaves the installed bundle as it was when %s", async (failure, error) => {
    const { release, prefix, install, marker, reported, leftovers } = standalone(`bundle-keep-${failure.replace(/\W+/g, "-")}`);
    expect((await install()).code).toBe(0);

    fs.rmSync(release, { recursive: true });
    writeBundleRelease(release, "1.3.0", failure.includes("brontes-lab") ? "broken" : "1.3.0");
    if (failure.includes("update.json")) {
      // Other bytes with a matching .sha256, but not the bytes that update.json names.
      const archive = path.join(release, BUNDLE);
      fs.appendFileSync(archive, "x");
      const hash = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
      fs.writeFileSync(`${archive}.sha256`, `${hash}  ${BUNDLE}\n`);
    }
    const result = await install(failure.includes("signature") ? { BRONTES_INSTALL_REQUIRE_SIGNATURE: "1" } : {});

    expect(result.code, describeFailure(result)).toBe(1);
    expect(result.stderr).toContain(error);
    expect(marker()).toBe("1.2.3");
    expect(await reported("brontes-lab")).toBe("1.2.3");
    expect(fs.existsSync(path.join(prefix, "lib", "brontes.prev"))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("puts the previous bundle and commands back when a command cannot be linked", async () => {
    const { dir, release, prefix, tools, install, marker, reported, leftovers } = standalone("bundle-rollback");
    expect((await install()).code).toBe(0);
    const bin = path.join(prefix, "bin");
    fs.rmSync(path.join(bin, "pickforge-viewer"));
    fs.rmSync(path.join(bin, "brontes"));
    writeExecutable(path.join(bin, "brontes"), versionScript("pickforge 1.2.3"));
    fs.rmSync(release, { recursive: true });
    writeBundleRelease(release, "1.3.0");
    const expectPrevious = async (): Promise<void> => {
      expect(marker()).toBe("1.2.3");
      expect(await reported("brontes-lab")).toBe("1.2.3");
      expect(fs.lstatSync(path.join(bin, "brontes")).isFile()).toBe(true);
      expect(fs.existsSync(path.join(bin, "pickforge-viewer"))).toBe(false);
      expect(leftovers()).toEqual([]);
    };

    // A directory where a command goes stops the install before the swap.
    fs.rmSync(path.join(bin, "pickforge-mcp"));
    fs.mkdirSync(path.join(bin, "pickforge-mcp"));
    const blocked = await install();
    expect(blocked.code, describeFailure(blocked)).toBe(1);
    expect(blocked.stderr).toContain(`${path.join(bin, "pickforge-mcp")} is a directory`);
    await expectPrevious();
    fs.rmdirSync(path.join(bin, "pickforge-mcp"));

    // A link that fails after the swap puts the bundle and every command back.
    const fakeBin = path.join(dir, "fake-bin");
    writeExecutable(
      path.join(fakeBin, "ln"),
      `#!/bin/sh\ncase "$*" in *link-pickforge-mcp) echo "ln: No space left on device" >&2; exit 1 ;; esac\nexec ${path.join(tools, "ln")} "$@"\n`,
    );
    const failed = await install({ PATH: `${fakeBin}:${tools}` });
    expect(failed.code, describeFailure(failed)).toBe(1);
    expect(failed.stderr).toContain("Brontes 1.3.0 could not be installed; the previous install was put back");
    await expectPrevious();
    expect(fs.existsSync(path.join(bin, "pickforge-mcp"))).toBe(false);

    // The install is still 1.2.3, so a retry installs 1.3.0.
    const retry = await install();
    expect(retry.code, describeFailure(retry)).toBe(0);
    expect(marker()).toBe("1.3.0");
    expect(await reported("pickforge-viewer")).toBe("pickforge-viewer 1.3.0");
  });

  it("checks update.json with minisign against the release key, and fails closed", async () => {
    const { dir, release, prefix, tools, install } = standalone("bundle-signature");
    const fakeBin = path.join(dir, "fake-bin");
    const log = path.join(dir, "minisign.log");
    const releaseKey = /export const UPDATE_PUBLIC_KEY = "([^"]+)"/.exec(
      fs.readFileSync(path.join(cliPackageDir, "src", "update", "release.ts"), "utf8"),
    )?.[1];

    // With minisign installed, a missing signature stops the install.
    recorder(path.join(fakeBin, "minisign"), log, 0);
    const unsigned = await install({ PATH: `${fakeBin}:${tools}` });
    expect(unsigned.code, describeFailure(unsigned)).toBe(1);
    expect(unsigned.stderr).toContain("update.json.minisig is missing, and a signature is required");
    expect(fs.existsSync(path.join(prefix, "lib", "brontes"))).toBe(false);
    expect(fs.existsSync(log)).toBe(false);
    fs.writeFileSync(path.join(release, "update.json.minisig"), "signature\n");

    const unchecked = await install({ BRONTES_INSTALL_REQUIRE_SIGNATURE: "1" });
    expect(unchecked.code, describeFailure(unchecked)).toBe(1);
    expect(unchecked.stderr).toContain("minisign is not installed, and a signature is required");
    expect(fs.existsSync(path.join(prefix, "lib", "brontes"))).toBe(false);

    recorder(path.join(fakeBin, "minisign"), log, 1);
    const rejected = await install({ PATH: `${fakeBin}:${tools}` });
    expect(rejected.code, describeFailure(rejected)).toBe(1);
    expect(rejected.stderr).toContain("the signature of update.json does not match the Brontes release key");
    expect(fs.existsSync(path.join(prefix, "lib", "brontes"))).toBe(false);

    recorder(path.join(fakeBin, "minisign"), log, 0);
    const accepted = await install({ PATH: `${fakeBin}:${tools}`, BRONTES_INSTALL_REQUIRE_SIGNATURE: "1" });
    expect(accepted.code, describeFailure(accepted)).toBe(0);
    expect(accepted.stdout).toContain("update.json of 1.2.3 has a valid signature.");
    expect(fs.readFileSync(log, "utf8").trim().split("\n").at(-1)).toMatch(
      new RegExp(`^-V -q -P ${releaseKey?.replace(/[+/]/g, "\\$&")} -m .*/update\\.json -x .*/update\\.json\\.minisig$`),
    );
  });

  it("installs the Rust binary alone on macOS arm64, and names no build for other targets", async () => {
    const { dir, prefix, tools, install, reported } = standalone("bundle-targets");
    const fakeBin = path.join(dir, "fake-bin");
    const uname = (kernel: string, machine: string) =>
      writeExecutable(
        path.join(fakeBin, "uname"),
        `#!/bin/sh\nif [ "\${1:-}" = "-s" ]; then echo ${kernel}; else echo ${machine}; fi\n`,
      );

    uname("Darwin", "arm64");
    const mac = await install({ PATH: `${fakeBin}:${tools}` });
    expect(mac.code, describeFailure(mac)).toBe(0);
    expect(fs.lstatSync(path.join(prefix, "bin", "brontes")).isFile()).toBe(true);
    expect(fs.readlinkSync(path.join(prefix, "bin", "pickforge"))).toBe("brontes");
    expect(await reported("pickforge")).toBe("pickforge 1.2.3");
    expect(fs.existsSync(path.join(prefix, "lib"))).toBe(false);
    expect(mac.stdout).not.toContain("brontes-lab agents install");

    uname("Plan9", "wasm64");
    const other = await install({ PATH: `${fakeBin}:${tools}` });
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("there is no standalone Brontes build for Plan9 wasm64");
    expect(other.stderr).toContain("BRONTES_INSTALL_RUNTIME=npm or bun");
  });
});

describe("packed tarball execution", () => {
  it(
    "runs pickforge-lab init via npm exec from the tarball (npx package form)",
    async () => {
      const { home, dir } = makeCase("npx-init");
      const project = path.join(dir, "project");
      fs.mkdirSync(project, { recursive: true });
      const result = await run(
        "npm",
        [
          "exec",
          "--yes",
          "--offline",
          `--package=${tarball}`,
          "--",
          "pickforge-lab",
          "init",
          "--profile",
          "generic",
          "--yes",
          "--json",
        ],
        { cwd: project, env: baseEnv(home) },
      );
      expect(result.code, describeFailure(result)).toBe(0);
      const report = JSON.parse(result.stdout) as Record<string, any>;
      expect(report.ok).toBe(true);
      expect(fs.existsSync(path.join(home, ".pickforge", "lab"))).toBe(true);
      expect(
        fs.existsSync(path.join(project, ".picklab", "config.json")),
      ).toBe(true);
    },
    NETWORK_TIMEOUT,
  );
});
