import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { lock, LockBusy } from "./lock.js";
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
/** The npm package that releases publish. */
const PACKAGE = "@pickforge/brontes";
/** The npm package of releases before the rename. Updates move it to `PACKAGE`. */
const LEGACY_PACKAGE = "pickforge";
/** The names that the lab entry point can have in the `bin` folder. */
const LAB_BINS = ["brontes-lab", "pickforge-lab"];

/** A global install that a package manager owns. */
export interface Install {
  manager: "npm" | "bun";
  /** The npm prefix, or the bun install root. */
  root: string;
  /** Where `pickforge-lab` and the Rust binaries are. */
  binDir: string;
  packageRoot: string;
  /** The npm package that is installed: `PACKAGE` or `LEGACY_PACKAGE`. */
  packageName: string;
}

/**
 * A standalone bundle that `install.sh` put in `<root>/lib/brontes`, with its
 * commands linked from `<root>/bin`. It needs no Node.js on the host.
 */
export interface BundleInstall {
  manager: "bundle";
  /** The install folder, `~/.local` by default. */
  root: string;
  binDir: string;
  /** `<root>/lib/brontes`. */
  bundleRoot: string;
  /** `<bundleRoot>/app`, the npm package that runs. */
  packageRoot: string;
  /** The release target of the bundle, such as `linux-x86_64`. */
  target: string;
}

/** The marker file of a bundle, which also names its version. */
const BUNDLE_MARKER = "brontes-bundle.json";
const bundleSchema = z.object({
  format: z.literal(1),
  version: z.string(),
  target: z.string().regex(/^[a-z0-9_-]+$/),
  commands: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).optional(),
});
type BundleMarker = z.infer<typeof bundleSchema>;
/** The commands that `<root>/bin` links into the bundle, when its marker names none. */
const BUNDLE_COMMANDS = [
  "brontes",
  "brontes-viewer",
  "brontes-lab",
  "brontes-mcp",
  "pickforge",
  "pickforge-viewer",
  "pickforge-lab",
  "pickforge-mcp",
];

function readBundleMarker(bundleRoot: string): BundleMarker | undefined {
  try {
    return bundleSchema.parse(JSON.parse(fs.readFileSync(path.join(bundleRoot, BUNDLE_MARKER), "utf8")));
  } catch {
    return undefined;
  }
}

/**
 * The bundle that `real` is the `app` folder of, when `<root>/bin` runs it.
 * The layout is `<root>/lib/brontes/app`.
 */
function findBundle(real: string): BundleInstall | undefined {
  const bundleRoot = path.dirname(real);
  const lib = path.dirname(bundleRoot);
  if (path.basename(real) !== "app" || path.basename(bundleRoot) !== "brontes" || path.basename(lib) !== "lib") {
    return undefined;
  }
  const marker = readBundleMarker(bundleRoot);
  if (marker === undefined) {
    return undefined;
  }
  const root = path.dirname(lib);
  const binDir = path.join(root, "bin");
  const runsThis = LAB_BINS.some((name) => {
    try {
      return fs.realpathSync(path.join(binDir, name)) === fs.realpathSync(path.join(bundleRoot, "bin", name));
    } catch {
      return false;
    }
  });
  if (!runsThis) {
    return undefined;
  }
  return { manager: "bundle", root, binDir, bundleRoot, packageRoot: real, target: marker.target };
}

/**
 * The standalone bundle that `packageRoot` belongs to (see `BundleInstall`),
 * or else the global npm or bun install that it is, by its place on disk:
 * `<prefix>/lib/node_modules/<package>` or
 * `<bun>/install/global/node_modules/<package>`, where the package is
 * `@pickforge/brontes` or the legacy `pickforge`. `undefined` for anything
 * else, such as a source checkout or a `node_modules` of a project, and when
 * neither `bin/brontes-lab` nor `bin/pickforge-lab` runs this package.
 */
export function findInstall(packageRoot: string): Install | BundleInstall | undefined {
  try {
    const real = fs.realpathSync(packageRoot);
    const bundle = findBundle(real);
    if (bundle !== undefined) {
      return bundle;
    }
    let packageName: string;
    let modules: string;
    if (path.basename(real) === "brontes" && path.basename(path.dirname(real)) === "@pickforge") {
      packageName = PACKAGE;
      modules = path.dirname(path.dirname(real));
    } else if (path.basename(real) === LEGACY_PACKAGE) {
      packageName = LEGACY_PACKAGE;
      modules = path.dirname(real);
    } else {
      return undefined;
    }
    if (path.basename(modules) !== "node_modules") {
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
    const entry = path.join(real, "dist", "pickforge-lab.js");
    const runsThis = LAB_BINS.some((name) => {
      try {
        return fs.realpathSync(path.join(binDir, name)) === entry;
      } catch {
        return false;
      }
    });
    if (!runsThis) {
      return undefined;
    }
    return { manager, root, binDir, packageRoot: real, packageName };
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
  /** The package is at the latest release, but these installed binaries report another version. */
  | { status: "mixed"; version: string; behind: string[] }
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

/**
 * One Rust program of a release. It installs as `brontes` or the legacy
 * `pickforge` name, and a release names its asset either way.
 */
interface Program {
  /** The names of the program in `bin`, the new one first. */
  names: string[];
  /** The asset names in update.json, the new one first. */
  assets: string[];
}

interface Binary {
  /** The file name in `bin`. */
  name: string;
  program: Program;
}

/** The Rust programs that a release has for a platform. */
function platformPrograms(platform: string, arch: string): Program[] {
  const program = (names: string[], target: string): Program => ({
    names,
    assets: names.map((name) => `${name}-${target}`),
  });
  if (platform === "linux" && arch === "x64") {
    return [
      program(["brontes", "pickforge"], "linux-x86_64"),
      program(["brontes-viewer", "pickforge-viewer"], "linux-x86_64"),
    ];
  }
  if (platform === "darwin" && arch === "arm64") {
    return [program(["brontes", "pickforge"], "macos-arm64")];
  }
  return [];
}

/** Whether `reported` is what a program prints for `--version` at `version`. */
function reports(program: Program, reported: string, version: string): boolean {
  return program.names.some((name) => reported === `${name} ${version}`);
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

/** Takes the update lock of an install and returns the function that frees it. */
function lockInstall(binDir: string): () => void {
  try {
    return lock(path.join(binDir, LOCK_FILE));
  } catch (error) {
    if (error instanceof LockBusy) {
      throw new Error(`another pickforge update is running (${error.message})`);
    }
    throw error;
  }
}

/** Whether the install has nothing to take from a release of `version`. */
function ahead(installed: string, version: string): boolean {
  return installed !== version && !isNewer(version, installed);
}

interface Behind {
  /** The installed binaries that do not report the version of the release. */
  stale: Array<Binary & { target: string }>;
  /** The programs of this platform that are not installed under any name. */
  skipped: string[];
}

/** Runs each installed Rust binary and compares what it reports with `version`. */
async function binariesBehind(
  deps: UpdateDeps,
  install: Install,
  version: string,
): Promise<Behind> {
  const behind: Behind = { stale: [], skipped: [] };
  for (const program of platformPrograms(deps.platform, deps.arch)) {
    let installed = false;
    for (const name of program.names) {
      const target = path.join(install.binDir, name);
      if (fs.lstatSync(target, { throwIfNoEntry: false }) === undefined) {
        continue;
      }
      installed = true;
      if (!reports(program, await versionOf(target), version)) {
        behind.stale.push({ name, program, target });
      }
    }
    if (!installed) {
      behind.skipped.push(program.names[0] ?? "");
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
  const asset = binary.program.assets.find((name) => release.assets[name] !== undefined);
  const entry = asset === undefined ? undefined : release.assets[asset];
  if (asset === undefined || entry === undefined) {
    throw new Error(
      `update.json of ${release.version} has no ${binary.program.assets.join(" or ")}`,
    );
  }
  const data = await deps.fetch(downloadUrl(release.version, asset), entry.size, DOWNLOAD_TIMEOUT_MS);
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  if (data.length !== entry.size || sha256 !== entry.sha256) {
    throw new Error(`${asset} does not match update.json`);
  }
  const file = path.join(staging, binary.name);
  fs.writeFileSync(file, data);
  fs.chmodSync(file, 0o755);
  const reported = await versionOf(file);
  if (!reports(binary.program, reported, release.version)) {
    const expected = `${binary.name} ${release.version}`;
    throw new Error(`the new ${binary.name} reported "${reported}"; expected "${expected}"`);
  }
  return { target: binary.target, file, previous: keep(binary.target, staging) };
}

/**
 * Copies the old binary into `staging`. The copy is made before the install
 * changes, so only renames inside one folder are left for after that.
 */
function keep(target: string, staging: string): string {
  const previous = path.join(staging, `${path.basename(target)}.prev`);
  try {
    fs.linkSync(target, previous);
  } catch {
    fs.copyFileSync(target, previous);
  }
  return previous;
}

interface Command {
  args: string[];
  text: string;
}

function packageCommand(install: Install, spec: string): Command {
  if (install.manager === "bun") {
    const args = ["add", "--global", spec];
    return { args, text: `BUN_INSTALL=${install.root} bun ${args.join(" ")}` };
  }
  // npm only warns about a Node.js that the package does not support.
  const args = ["install", "--global", "--engine-strict", "--prefix", install.root, spec];
  return { args, text: `npm ${args.join(" ")}` };
}

function removeCommand(install: Install, name: string): Command {
  if (install.manager === "bun") {
    const args = ["remove", "--global", name];
    return { args, text: `BUN_INSTALL=${install.root} bun ${args.join(" ")}` };
  }
  const args = ["uninstall", "--global", "--prefix", install.root, name];
  return { args, text: `npm ${args.join(" ")}` };
}

/** The commands that bring the install back to `name@version`. */
function restoreText(install: Install, name: string, version: string): string {
  const steps: string[] = [];
  if (name !== PACKAGE) {
    steps.push(removeCommand(install, PACKAGE).text);
  }
  steps.push(packageCommand(install, `${name}@${version}`).text);
  return steps.join(" && ");
}

const LEGACY_BACKUP_DIR = ".pickforge-legacy.prev";
const LEGACY_BACKUP_LAUNCHER = "pickforge-lab.prev";
const PACKAGE_BINS = ["brontes-lab", "brontes-mcp", "pickforge-lab", "pickforge-mcp"] as const;

type RunCommand = (cmd: Command, envOverride?: NodeJS.ProcessEnv) => Promise<void>;

function bunEnv(base: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  return {
    ...base,
    BUN_INSTALL: root,
    BUN_INSTALL_GLOBAL_DIR: path.join(root, "install", "global"),
    BUN_INSTALL_BIN: path.join(root, "bin"),
  };
}

function makeRunner(deps: UpdateDeps, install: Install): RunCommand {
  const command = install.manager;
  return async ({ args, text }, envOverride) => {
    const baseEnv = command === "bun" ? bunEnv(deps.env, install.root) : deps.env;
    const env = envOverride === undefined ? baseEnv : { ...baseEnv, ...envOverride };
    let code: number;
    try {
      code = await deps.run(command, args, env);
    } catch (error) {
      throw new Error(`${command} did not start: ${message(error)}`);
    }
    if (code !== 0) {
      throw new Error(`${text} failed with exit code ${code}`);
    }
  };
}

function packageDepNames(pkgDir: string): string[] {
  try {
    const raw = fs.readFileSync(path.join(pkgDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    return [
      ...Object.keys(parsed.dependencies ?? {}),
      ...Object.keys(parsed.optionalDependencies ?? {}),
      ...Object.keys(parsed.peerDependencies ?? {}),
    ];
  } catch {
    return [];
  }
}

function copyDereferenced(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, {
    recursive: true,
    dereference: true,
    filter: (entry) => {
      try {
        fs.statSync(entry);
        return true;
      } catch {
        return false;
      }
    },
  });
}

function localNodeModulesOf(pkgDir: string): string {
  const parent = path.dirname(pkgDir);
  return path.basename(parent).startsWith("@") ? path.dirname(parent) : parent;
}

function resolveDependencyDir(
  depName: string,
  fromRealDir: string,
  parentNodeModules: string,
): string | undefined {
  const candidates = [
    path.join(fromRealDir, "node_modules", depName),
    path.join(localNodeModulesOf(fromRealDir), depName),
    path.join(parentNodeModules, depName),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function saveLegacyBackup(install: Install): { backupDir: string; launcher: string } {
  const backupDir = path.join(install.binDir, LEGACY_BACKUP_DIR);
  const launcher = path.join(install.binDir, LEGACY_BACKUP_LAUNCHER);
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.rmSync(launcher, { force: true });

  const backupModules = path.join(backupDir, "node_modules");
  const rootDest = path.join(backupModules, install.packageName);
  const parentNodeModules = localNodeModulesOf(install.packageRoot);
  copyDereferenced(install.packageRoot, rootDest);

  const copied = new Set<string>([install.packageName]);
  const queue: string[] = [install.packageRoot];
  while (queue.length > 0) {
    const currentSrc = queue.shift()!;
    const realSrc = fs.realpathSync(currentSrc);
    for (const depName of packageDepNames(realSrc)) {
      if (copied.has(depName)) continue;
      const depSrc = resolveDependencyDir(depName, realSrc, parentNodeModules);
      if (depSrc === undefined) continue;
      copied.add(depName);
      copyDereferenced(depSrc, path.join(backupModules, depName));
      queue.push(depSrc);
    }
  }

  fs.symlinkSync(path.join(rootDest, "dist", "pickforge-lab.js"), launcher);
  return { backupDir, launcher };
}

function clearLegacyBackup(backup: { backupDir: string; launcher: string }): void {
  fs.rmSync(backup.launcher, { force: true });
  fs.rmSync(backup.backupDir, { recursive: true, force: true });
}

function removeConflictingBinLinks(binDir: string): void {
  for (const name of PACKAGE_BINS) {
    const linkPath = path.join(binDir, name);
    const stat = fs.lstatSync(linkPath, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isSymbolicLink()) continue;
    try {
      const target = fs.readlinkSync(linkPath);
      const broken = !fs.existsSync(linkPath);
      if (broken || target.includes("@pickforge/brontes") || target.includes(`@pickforge${path.sep}brontes`)) {
        fs.unlinkSync(linkPath);
      }
    } catch {
      // Ignore concurrent cleanup failures; restore verification checks the final state.
    }
  }
}

async function stageLegacyReplacement(
  run: RunCommand,
  deps: UpdateDeps,
  install: Install,
  version: string,
  staging: string,
): Promise<void> {
  const stageRoot = path.join(staging, "pkg-stage");
  fs.mkdirSync(path.join(stageRoot, "bin"), { recursive: true });
  const stagedInstall: Install = { ...install, root: stageRoot, binDir: path.join(stageRoot, "bin") };
  const envOverride = install.manager === "bun" ? bunEnv(deps.env, stageRoot) : undefined;
  await run(packageCommand(stagedInstall, `${PACKAGE}@${version}`), envOverride);
  const stagedLab = path.join(stageRoot, "bin", "pickforge-lab");
  const reported = await versionOf(process.execPath, [stagedLab]);
  if (reported !== version) {
    throw new Error(
      `staged ${PACKAGE}@${version} reported "${reported}"; expected "${version}". Live install was not changed`,
    );
  }
}

async function verifyLiveLab(
  install: Install,
  expected: string,
  from: string,
  restore: string,
): Promise<void> {
  // `pickforge-lab` is the command that both packages have.
  const reported = await versionOf(process.execPath, [path.join(install.binDir, "pickforge-lab")]);
  if (reported !== expected) {
    throw new Error(
      `after ${install.manager} finished, pickforge-lab reported "${reported}"; expected ` +
        `"${expected}". Go back to ${from} with: ${restore}`,
    );
  }
}

async function rollbackLegacyInstall(
  run: RunCommand,
  install: Install,
  from: string,
  restore: string,
  cause: unknown,
): Promise<never> {
  try {
    await run(removeCommand(install, PACKAGE)).catch(() => {});
    removeConflictingBinLinks(install.binDir);
    await run(packageCommand(install, `${install.packageName}@${from}`));
    const restored = await versionOf(process.execPath, [path.join(install.binDir, "pickforge-lab")]);
    if (restored !== from) {
      throw new Error(`restored pickforge-lab reported "${restored}"`);
    }
  } catch {
    throw new Error(`${message(cause)}. Go back to ${from} with: ${restore}`);
  }
  throw new Error(`${message(cause)}. ${install.packageName}@${from} was put back`);
}

/**
 * Installs `@pickforge/brontes@<version>` into the install with its package
 * manager. For a legacy `pickforge` install, the new package is staged and
 * verified in an isolated prefix first, a local recovery backup is saved, then
 * legacy `pickforge` is swapped out. Any install or version-probe failure
 * removes partial scoped links and restores the legacy package.
 */
async function installPackage(
  deps: UpdateDeps,
  install: Install,
  version: string,
  from: string,
  staging: string,
): Promise<void> {
  const run = makeRunner(deps, install);
  const restore = restoreText(install, install.packageName, from);
  const legacy = install.packageName !== PACKAGE;
  if (!legacy) {
    await run(packageCommand(install, `${PACKAGE}@${version}`));
    await verifyLiveLab(install, version, from, restore);
    return;
  }

  await stageLegacyReplacement(run, deps, install, version, staging);
  const backup = saveLegacyBackup(install);
  try {
    await run(removeCommand(install, install.packageName));
    await run(packageCommand(install, `${PACKAGE}@${version}`));
    await verifyLiveLab(install, version, from, restore);
    clearLegacyBackup(backup);
  } catch (error) {
    try {
      await rollbackLegacyInstall(run, install, from, restore, error);
    } finally {
      const live = await versionOf(process.execPath, [path.join(install.binDir, "pickforge-lab")]);
      if (live === from) {
        clearLegacyBackup(backup);
      }
    }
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
  // Before the first download: what cannot be replaced or kept stops the update.
  for (const { target } of stale) {
    if (!fs.lstatSync(target).isFile()) {
      throw new Error(`${target} is not a regular file, so it cannot be replaced`);
    }
    const kept = fs.lstatSync(`${target}.prev`, { throwIfNoEntry: false });
    if (kept !== undefined && !kept.isFile()) {
      throw new Error(`${target}.prev is not a regular file, so the old binary cannot go there`);
    }
  }
  const staging = fs.mkdtempSync(path.join(install.binDir, ".pickforge-update-"));
  try {
    const staged: Staged[] = [];
    for (const binary of stale) {
      staged.push(await stage(deps, release, binary, staging));
    }
    // The binaries are ready. Only now does anything of the install change.
    if (packageBehind) {
      await installPackage(deps, install, release.version, from, staging);
    }
    const kept = staged.map((entry) => replace(entry, release.version));
    return { status: "updated", from, to: release.version, kept, skipped };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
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
      "this pickforge-lab is not a standalone bundle or a global npm or bun " +
        `install, so it cannot update itself. Install the latest release with: ${INSTALLER}`,
    );
  }
  const release = await latestRelease(deps.fetch, deps.publicKey, LOOKUP_TIMEOUT_MS);
  if (install.manager === "bundle") {
    return updateBundle(deps, install, release, checkOnly);
  }
  const newer = isNewer(release.version, deps.current);
  if (checkOnly && newer) {
    return { status: "available", current: deps.current, latest: release.version };
  }
  // With nothing to do, the install is not written to, so this answer also
  // comes on an install that this user cannot change.
  const behind =
    newer || ahead(deps.current, release.version)
      ? []
      : (await binariesBehind(deps, install, release.version)).stale.map(({ name }) => name);
  if (!newer && behind.length === 0) {
    return { status: "current", version: deps.current };
  }
  if (checkOnly) {
    return { status: "mixed", version: deps.current, behind };
  }
  const unlock = lockInstall(install.binDir);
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

/**
 * Brings a standalone bundle to `release`. The new bundle is downloaded,
 * checked against the signed manifest, unpacked and run next to the live one.
 * Only then does `<root>/lib/brontes` move to `brontes.prev` and the new one
 * take its place. When the new `brontes-lab` does not start from `<root>/bin`,
 * the old bundle goes back.
 */
async function updateBundle(
  deps: UpdateDeps,
  install: BundleInstall,
  release: Release,
  checkOnly: boolean,
): Promise<UpdateResult> {
  if (!isNewer(release.version, deps.current)) {
    return { status: "current", version: deps.current };
  }
  if (checkOnly) {
    return { status: "available", current: deps.current, latest: release.version };
  }
  const unlock = lockInstall(install.binDir);
  try {
    // Another update can have finished since this process started.
    const onDisk = readBundleMarker(install.bundleRoot)?.version ?? deps.current;
    if (!isNewer(release.version, onDisk)) {
      return { status: "current", version: onDisk };
    }
    return await installBundle(deps, install, release, onDisk);
  } finally {
    unlock();
  }
}

async function installBundle(
  deps: UpdateDeps,
  install: BundleInstall,
  release: Release,
  from: string,
): Promise<UpdateResult> {
  const asset = `brontes-bundle-${install.target}.tar.gz`;
  const entry = release.assets[asset];
  if (entry === undefined) {
    throw new Error(`update.json of ${release.version} has no ${asset}`);
  }
  const staging = fs.mkdtempSync(path.join(path.dirname(install.bundleRoot), ".brontes-update-"));
  try {
    const data = await deps.fetch(downloadUrl(release.version, asset), entry.size, DOWNLOAD_TIMEOUT_MS);
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    if (data.length !== entry.size || sha256 !== entry.sha256) {
      throw new Error(`${asset} does not match update.json`);
    }
    const archive = path.join(staging, asset);
    fs.writeFileSync(archive, data);
    const code = await deps.run("tar", ["-xzf", archive, "-C", staging, "--no-same-owner"], deps.env);
    if (code !== 0) {
      throw new Error(`tar could not unpack ${asset}: exit code ${code}`);
    }
    const next = path.join(staging, "brontes");
    const marker = readBundleMarker(next);
    if (marker?.version !== release.version || marker.target !== install.target) {
      throw new Error(`${asset} is not the ${install.target} bundle of ${release.version}`);
    }
    await probeBundle(next, release.version);

    const links = missingCommandLinks(install, marker.commands ?? BUNDLE_COMMANDS);

    // The new bundle runs. Only now does anything of the install change.
    // The swap, the new links and the live check succeed together, or all go back.
    const previous = `${install.bundleRoot}.prev`;
    fs.rmSync(previous, { recursive: true, force: true });
    fs.renameSync(install.bundleRoot, previous);
    const linked: string[] = [];
    try {
      fs.renameSync(next, install.bundleRoot);
      for (const { link, target } of links) {
        fs.symlinkSync(target, link);
        linked.push(link);
      }
      const live = await versionOf(path.join(install.binDir, "brontes-lab"));
      if (live !== release.version) {
        throw new Error(`after the update, brontes-lab reported "${live}"; expected "${release.version}"`);
      }
    } catch (error) {
      for (const link of linked) {
        fs.rmSync(link, { force: true });
      }
      if (fs.lstatSync(install.bundleRoot, { throwIfNoEntry: false }) !== undefined) {
        fs.renameSync(install.bundleRoot, path.join(staging, "failed"));
      }
      fs.renameSync(previous, install.bundleRoot);
      throw new Error(`${message(error)}. ${from} was put back`);
    }
    return { status: "updated", from, to: release.version, kept: [previous], skipped: [] };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** Runs the commands of an unpacked bundle and compares their versions with `version`. */
async function probeBundle(bundleRoot: string, version: string): Promise<void> {
  const bin = path.join(bundleRoot, "bin");
  const checks: Array<[string, string[]]> = [
    ["brontes", [`brontes ${version}`, `pickforge ${version}`]],
    ["brontes-viewer", [`brontes-viewer ${version}`, `pickforge-viewer ${version}`]],
    ["brontes-lab", [version]],
  ];
  for (const [name, accepted] of checks) {
    const reported = await versionOf(path.join(bin, name));
    if (!accepted.includes(reported)) {
      throw new Error(`the new ${name} reported "${reported}"; expected "${accepted[0]}"`);
    }
  }
}

/**
 * The links to add in `<root>/bin` for the commands of the bundle that are not
 * there yet. It throws, before anything changes, when a command is a folder.
 */
function missingCommandLinks(install: BundleInstall, commands: string[]): Array<{ link: string; target: string }> {
  const links: Array<{ link: string; target: string }> = [];
  for (const name of commands) {
    const link = path.join(install.binDir, name);
    const stat = fs.lstatSync(link, { throwIfNoEntry: false });
    if (stat?.isDirectory() === true) {
      throw new Error(`${link} is a directory, so the ${name} command cannot go there`);
    }
    if (stat === undefined) {
      links.push({ link, target: path.join("..", "lib", "brontes", "bin", name) });
    }
  }
  return links;
}
