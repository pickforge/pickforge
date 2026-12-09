import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  downloadUrl,
  isNewer,
  newerRelease,
  type Fetch,
  type Release,
} from "./release.js";

const LOOKUP_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_OUTPUT_LIMIT = 4096;
const LOCK_FILE = ".pickforge-update.lock";
const INSTALLER = "curl -fsSL https://pickforge.dev/install.sh | sh";

/** A global install that a package manager owns. */
export interface Install {
  manager: "npm" | "bun";
  /** The npm prefix, or the bun install root. */
  root: string;
  /** Where `pickforge-lab` and the Rust binaries are. */
  binDir: string;
  packageRoot: string;
}

/**
 * The global npm or bun install that `packageRoot` is, by its place on disk:
 * `<prefix>/lib/node_modules/pickforge` or
 * `<bun>/install/global/node_modules/pickforge`. `undefined` for anything
 * else, such as a source checkout or a `node_modules` of a project, and when
 * `bin/pickforge-lab` of that install does not run this package.
 */
export function findInstall(packageRoot: string): Install | undefined {
  try {
    const real = fs.realpathSync(packageRoot);
    const modules = path.dirname(real);
    if (path.basename(real) !== "pickforge" || path.basename(modules) !== "node_modules") {
      return undefined;
    }
    const parent = path.dirname(modules);
    const above = path.dirname(parent);
    let manager: Install["manager"];
    let root: string;
    if (path.basename(parent) === "lib") {
      manager = "npm";
      root = above;
    } else if (path.basename(parent) === "global" && path.basename(above) === "install") {
      manager = "bun";
      root = path.dirname(above);
    } else {
      return undefined;
    }
    const binDir = path.join(root, "bin");
    const entry = fs.realpathSync(path.join(binDir, "pickforge-lab"));
    if (entry !== path.join(real, "dist", "pickforge-lab.js")) {
      return undefined;
    }
    return { manager, root, binDir, packageRoot: real };
  } catch {
    return undefined;
  }
}

/** Runs a package manager and returns its exit code. */
export type Run = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<number>;

/** The real `Run`. The output of the child goes to stderr, so stdout stays clean. */
export const runPackageManager: Run = (command, args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", 2, 2] });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });

export interface UpdateDeps {
  fetch: Fetch;
  publicKey: string;
  /** The version of the code that runs. */
  current: string;
  packageRoot: string;
  platform: string;
  arch: string;
  run: Run;
  env: NodeJS.ProcessEnv;
}

export type UpdateResult =
  | { status: "current"; version: string }
  | { status: "available"; current: string; latest: string }
  | {
      status: "updated";
      from: string;
      to: string;
      /** The old binaries, kept next to the new ones. */
      kept: string[];
      /** Release binaries of this platform that this install does not have. */
      skipped: string[];
    };

interface Binary {
  asset: string;
  name: string;
}

/** The Rust binaries that a release has for a platform. */
function platformBinaries(platform: string, arch: string): Binary[] {
  if (platform === "linux" && arch === "x64") {
    return [
      { asset: "pickforge-linux-x86_64", name: "pickforge" },
      { asset: "pickforge-viewer-linux-x86_64", name: "pickforge-viewer" },
    ];
  }
  if (platform === "darwin" && arch === "arm64") {
    return [{ asset: "pickforge-macos-arm64", name: "pickforge" }];
  }
  return [];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What `<file> [args] --version` prints, or the reason it did not run. */
function versionOf(file: string, args: string[] = []): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(file, [...args, "--version"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PROBE_TIMEOUT_MS,
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(0, PROBE_OUTPUT_LIMIT);
    });
    child.on("error", (error) => resolve(`no version: ${message(error)}`));
    child.on("close", (code) =>
      resolve(code === 0 ? output.trim() : `no version: exit code ${String(code)}`),
    );
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Takes the update lock of an install and returns the function that frees it.
 * The lock is a file with the process id. A lock whose process is gone is
 * replaced. Two updates that replace the same dead lock at the same moment
 * can both get it; Node has no advisory file lock to close that gap.
 */
function lock(binDir: string): () => void {
  const file = path.join(binDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      return () => fs.rmSync(file, { force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw new Error(
          `cannot write to ${binDir} (${code ?? message(error)}); ` +
            "this install belongs to another user or is read-only",
        );
      }
      let owner = Number.NaN;
      try {
        owner = Number(fs.readFileSync(file, "utf8"));
      } catch {
        // The owner removed it between the two calls; try again.
      }
      if (Number.isInteger(owner) && owner > 0 && alive(owner)) {
        break;
      }
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error("another pickforge update is running");
}

/** Downloads one binary into `staging`, checks it against the manifest, and runs it. */
async function stage(
  deps: UpdateDeps,
  release: Release,
  binary: Binary,
  staging: string,
): Promise<string> {
  const entry = release.assets[binary.asset];
  if (entry === undefined) {
    throw new Error(`update.json of ${release.version} has no ${binary.asset}`);
  }
  const data = await deps.fetch(
    downloadUrl(release.version, binary.asset),
    entry.size,
    DOWNLOAD_TIMEOUT_MS,
  );
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  if (data.length !== entry.size || sha256 !== entry.sha256) {
    throw new Error(`${binary.asset} does not match update.json`);
  }
  const file = path.join(staging, binary.name);
  fs.writeFileSync(file, data);
  fs.chmodSync(file, 0o755);
  const expected = `${binary.name} ${release.version}`;
  const reported = await versionOf(file);
  if (reported !== expected) {
    throw new Error(`the new ${binary.name} reported "${reported}"; expected "${expected}"`);
  }
  return file;
}

/** Installs `pickforge@<version>` into the install with its package manager. */
async function installPackage(
  deps: UpdateDeps,
  install: Install,
  version: string,
): Promise<void> {
  const spec = `pickforge@${version}`;
  const command = install.manager;
  const args =
    command === "bun"
      ? ["add", "--global", spec]
      : ["install", "--global", "--prefix", install.root, spec];
  const env = command === "bun" ? { ...deps.env, BUN_INSTALL: install.root } : deps.env;
  let code: number;
  try {
    code = await deps.run(command, args, env);
  } catch (error) {
    throw new Error(`${command} did not start: ${message(error)}`);
  }
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${code}`);
  }
  const reported = await versionOf(process.execPath, [
    path.join(install.binDir, "pickforge-lab"),
  ]);
  if (reported !== version) {
    throw new Error(
      `after ${command} finished, pickforge-lab reported "${reported}"; expected "${version}"`,
    );
  }
}

/** Renames `file` over `target` and keeps the old target as `<target>.prev`. */
function swap(target: string, file: string, version: string): string {
  const previous = `${target}.prev`;
  try {
    fs.rmSync(previous, { force: true });
    try {
      fs.linkSync(target, previous);
    } catch {
      fs.copyFileSync(target, previous);
    }
    fs.renameSync(file, target);
  } catch (error) {
    throw new Error(
      `the npm package is now ${version}, but ${target} was not replaced: ` +
        `${message(error)}. Repair the install with: ${INSTALLER}`,
    );
  }
  return previous;
}

async function installRelease(
  deps: UpdateDeps,
  install: Install,
  release: Release,
  from: string,
): Promise<UpdateResult> {
  const staging = fs.mkdtempSync(path.join(install.binDir, ".pickforge-update-"));
  try {
    const staged: Array<{ target: string; file: string }> = [];
    const skipped: string[] = [];
    for (const binary of platformBinaries(deps.platform, deps.arch)) {
      const target = path.join(install.binDir, binary.name);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (stat === undefined) {
        skipped.push(binary.name);
      } else if (!stat.isFile()) {
        throw new Error(`${target} is not a regular file, so it cannot be replaced`);
      } else {
        staged.push({ target, file: await stage(deps, release, binary, staging) });
      }
    }
    // The binaries are ready. Only now does anything of the install change.
    await installPackage(deps, install, release.version);
    const kept = staged.map(({ target, file }) => swap(target, file, release.version));
    return { status: "updated", from, to: release.version, kept, skipped };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Installs the latest published release when it is newer and signed. With
 * `checkOnly`, it reports and changes nothing. The npm package and the Rust
 * binaries that are installed next to `pickforge-lab` move to one version.
 */
export async function update(
  deps: UpdateDeps,
  checkOnly: boolean,
): Promise<UpdateResult> {
  const install = findInstall(deps.packageRoot);
  if (install === undefined) {
    throw new Error(
      "this pickforge-lab is not a global npm or bun install, so it cannot " +
        `update itself. Install the latest release with: ${INSTALLER}`,
    );
  }
  const release = await newerRelease(
    deps.fetch,
    deps.publicKey,
    deps.current,
    LOOKUP_TIMEOUT_MS,
  );
  if (release === undefined) {
    return { status: "current", version: deps.current };
  }
  if (checkOnly) {
    return { status: "available", current: deps.current, latest: release.version };
  }
  const unlock = lock(install.binDir);
  try {
    // Another update can have finished since this process started.
    const onDisk = (
      JSON.parse(
        fs.readFileSync(path.join(install.packageRoot, "package.json"), "utf8"),
      ) as { version: string }
    ).version;
    if (!isNewer(release.version, onDisk)) {
      return { status: "current", version: onDisk };
    }
    return await installRelease(deps, install, release, onDisk);
  } finally {
    unlock();
  }
}
