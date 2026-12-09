import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  downloadUrl,
  isNewer,
  latestRelease,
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
      /** The version of the npm package before. It equals `to` when only binaries were behind. */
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

function alive(pid: number | undefined): boolean {
  if (pid === undefined) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The process that holds a lock, or `undefined` when no lock is there. */
function holder(file: string): number | undefined {
  try {
    const pid = Number(fs.readlinkSync(file));
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Makes `file` a symbolic link to the id of this process. That is one call,
 * so a lock never exists without its holder. `false` when `file` exists.
 */
function claim(file: string): boolean {
  try {
    fs.symlinkSync(String(process.pid), file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return false;
    }
    throw new Error(
      `cannot write to ${path.dirname(file)} (${code ?? message(error)}); ` +
        "this install belongs to another user or is read-only",
    );
  }
}

/** Removes a lock that this process holds. */
function free(file: string): void {
  if (holder(file) === process.pid) {
    fs.rmSync(file, { force: true });
  }
}

/**
 * Takes the update lock of an install and returns the function that frees it.
 * A lock whose process is gone is replaced. Only the process that holds the
 * second lock, the breaker, removes a lock, and it looks at the lock again
 * first. So two updates cannot remove the lock of each other.
 */
function lock(binDir: string): () => void {
  const file = path.join(binDir, LOCK_FILE);
  const breaker = `${file}.break`;
  if (claim(file)) {
    return () => free(file);
  }
  if (!alive(holder(file)) && claim(breaker)) {
    try {
      if (!alive(holder(file))) {
        fs.rmSync(file, { force: true });
      }
      if (claim(file)) {
        return () => free(file);
      }
    } finally {
      free(breaker);
    }
  }
  const pid = holder(file);
  throw new Error(
    alive(pid)
      ? `another pickforge update is running (process ${pid} holds ${file}; ` +
          "remove that file when the process is not an update)"
      : `another pickforge update is running, or one stopped and left ${breaker}; ` +
          "remove that file when no update runs",
  );
}

/** Whether the install has nothing to take from a release of `version`. */
function ahead(installed: string, version: string): boolean {
  return installed !== version && !isNewer(version, installed);
}

interface Behind {
  /** The installed binaries that do not report the version of the release. */
  stale: Array<Binary & { target: string }>;
  /** The binaries of this platform that are not installed. */
  skipped: string[];
}

/** Runs each installed Rust binary and compares what it reports with `version`. */
async function binariesBehind(
  deps: UpdateDeps,
  install: Install,
  version: string,
): Promise<Behind> {
  const behind: Behind = { stale: [], skipped: [] };
  for (const binary of platformBinaries(deps.platform, deps.arch)) {
    const target = path.join(install.binDir, binary.name);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat === undefined) {
      behind.skipped.push(binary.name);
    } else if (!stat.isFile()) {
      throw new Error(`${target} is not a regular file, so it cannot be replaced`);
    } else if ((await versionOf(target)) !== `${binary.name} ${version}`) {
      behind.stale.push({ ...binary, target });
    }
  }
  return behind;
}

interface Staged {
  target: string;
  /** The new binary, in the staging folder. */
  file: string;
  /** A copy of the old binary, in the staging folder. */
  previous: string;
}

/** Downloads one binary into `staging`, checks it against the manifest, and runs it. */
async function stage(
  deps: UpdateDeps,
  release: Release,
  binary: Binary & { target: string },
  staging: string,
): Promise<Staged> {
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
  return { target: binary.target, file, previous: keep(binary.target, staging) };
}

/**
 * Copies the old binary into `staging`. The copy is made before the install
 * changes, so only renames inside one folder are left for after that.
 */
function keep(target: string, staging: string): string {
  const kept = fs.lstatSync(`${target}.prev`, { throwIfNoEntry: false });
  if (kept !== undefined && !kept.isFile()) {
    throw new Error(`${target}.prev is not a regular file, so the old binary cannot go there`);
  }
  const previous = path.join(staging, `${path.basename(target)}.prev`);
  try {
    fs.linkSync(target, previous);
  } catch {
    fs.copyFileSync(target, previous);
  }
  return previous;
}

function packageCommand(install: Install, version: string): { args: string[]; text: string } {
  const spec = `pickforge@${version}`;
  if (install.manager === "bun") {
    const args = ["add", "--global", spec];
    return { args, text: `BUN_INSTALL=${install.root} bun ${args.join(" ")}` };
  }
  // npm only warns about a Node.js that the package does not support.
  const args = ["install", "--global", "--engine-strict", "--prefix", install.root, spec];
  return { args, text: `npm ${args.join(" ")}` };
}

/** Installs `pickforge@<version>` into the install with its package manager. */
async function installPackage(
  deps: UpdateDeps,
  install: Install,
  version: string,
  from: string,
): Promise<void> {
  const command = install.manager;
  const { args, text } = packageCommand(install, version);
  const env = command === "bun" ? { ...deps.env, BUN_INSTALL: install.root } : deps.env;
  let code: number;
  try {
    code = await deps.run(command, args, env);
  } catch (error) {
    throw new Error(`${command} did not start: ${message(error)}`);
  }
  if (code !== 0) {
    throw new Error(`${text} failed with exit code ${code}`);
  }
  const reported = await versionOf(process.execPath, [
    path.join(install.binDir, "pickforge-lab"),
  ]);
  if (reported !== version) {
    throw new Error(
      `after ${command} finished, pickforge-lab reported "${reported}"; expected ` +
        `"${version}". Go back to ${from} with: ${packageCommand(install, from).text}`,
    );
  }
}

/** Moves the new binary to `target` and the old one to `<target>.prev`. */
function replace(staged: Staged, version: string): string {
  const previous = `${staged.target}.prev`;
  try {
    fs.renameSync(staged.previous, previous);
    fs.renameSync(staged.file, staged.target);
  } catch (error) {
    throw new Error(
      `the npm package is ${version}, but ${staged.target} was not replaced: ` +
        `${message(error)}. Run 'pickforge-lab update' again to replace it`,
    );
  }
  return previous;
}

/** Brings the npm package and the installed binaries to `release`. */
async function installRelease(
  deps: UpdateDeps,
  install: Install,
  release: Release,
  from: string,
): Promise<UpdateResult> {
  const { stale, skipped } = await binariesBehind(deps, install, release.version);
  const packageBehind = isNewer(release.version, from);
  if (!packageBehind && stale.length === 0) {
    return { status: "current", version: from };
  }
  const staging = fs.mkdtempSync(path.join(install.binDir, ".pickforge-update-"));
  try {
    const staged: Staged[] = [];
    for (const binary of stale) {
      staged.push(await stage(deps, release, binary, staging));
    }
    // The binaries are ready. Only now does anything of the install change.
    if (packageBehind) {
      await installPackage(deps, install, release.version, from);
    }
    const kept = staged.map((entry) => replace(entry, release.version));
    return { status: "updated", from, to: release.version, kept, skipped };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** Whether the package or an installed binary is behind `release`. */
async function behind(
  deps: UpdateDeps,
  install: Install,
  release: Release,
  newer: boolean,
): Promise<boolean> {
  return newer || (await binariesBehind(deps, install, release.version)).stale.length > 0;
}

/**
 * Installs the latest published release when its manifest is signed and a
 * part of this install is behind it. With `checkOnly`, it reports and changes
 * nothing. The npm package and the Rust binaries that are installed next to
 * `pickforge-lab` move to one version, so a second run repairs an update that
 * stopped between the package and the binaries.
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
  const release = await latestRelease(deps.fetch, deps.publicKey, LOOKUP_TIMEOUT_MS);
  const newer = isNewer(release.version, deps.current);
  const current: UpdateResult = { status: "current", version: deps.current };
  if (checkOnly) {
    return newer ? { status: "available", current: deps.current, latest: release.version } : current;
  }
  // With nothing to do, the install is not written to, so this answer also
  // comes on an install that this user cannot change.
  if (ahead(deps.current, release.version) || !(await behind(deps, install, release, newer))) {
    return current;
  }
  const unlock = lock(install.binDir);
  try {
    // Another update can have finished since this process started.
    const onDisk = (
      JSON.parse(
        fs.readFileSync(path.join(install.packageRoot, "package.json"), "utf8"),
      ) as { version: string }
    ).version;
    if (ahead(onDisk, release.version)) {
      return { status: "current", version: onDisk };
    }
    return await installRelease(deps, install, release, onDisk);
  } finally {
    unlock();
  }
}
