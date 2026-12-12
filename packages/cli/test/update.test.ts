import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runUpdate } from "../src/commands/update.js";
import { buildProgram, withoutNotice } from "../src/program.js";
import { findInstall, runPackageManager, update, type UpdateDeps } from "../src/update/install.js";
import { afterCommand, updateStatus, type NoticeDeps } from "../src/update/notice.js";
import {
  downloadUrl,
  httpsFetch,
  isNewer,
  MANIFEST_URL,
  UPDATE_PUBLIC_KEY,
  type Fetch,
} from "../src/update/release.js";

// The fixtures are release 9.9.9: a manifest that real minisign signed with a
// throwaway key, and the two "binaries" it names, which are shell scripts.
const FIXTURES = fileURLToPath(new URL("./fixtures/update/", import.meta.url));
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES, name));
// update.pub is a minisign public file: a comment line, then the key.
const TEST_KEY = fixture("update.pub").toString("utf8").trim().split("\n")[1] ?? "";
const DAY_MS = 24 * 60 * 60 * 1000;
const START = 1_800_000_000_000;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-update-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** An in-memory release server. `requests` lists the URLs that were read. */
function server(overrides: Record<string, Buffer> = {}) {
  const files: Record<string, Buffer> = {
    [MANIFEST_URL]: fixture("update.json"),
    [downloadUrl("9.9.9", "update.json.minisig")]: fixture("update.json.minisig"),
    [downloadUrl("9.9.9", "pickforge-linux-x86_64")]: fixture("pickforge-linux-x86_64"),
    [downloadUrl("9.9.9", "pickforge-viewer-linux-x86_64")]: fixture(
      "pickforge-viewer-linux-x86_64",
    ),
    ...overrides,
  };
  const requests: string[] = [];
  const fetch: Fetch = async (url, limit) => {
    requests.push(url);
    const body = files[url];
    if (body === undefined || body.length > limit) {
      throw new Error(`${url} is missing or larger than ${limit} bytes`);
    }
    return body;
  };
  return { fetch, requests };
}

function script(file: string, line: string): void {
  fs.writeFileSync(file, `#!/bin/sh\necho "${line}"\n`, { mode: 0o755 });
}

/**
 * A global install of 0.7.1 in the layout of npm or bun: the
 * `@pickforge/brontes` package, or with `legacy` the `pickforge` package.
 */
function install(
  manager: "npm" | "bun",
  binaries = ["pickforge", "pickforge-viewer"],
  legacy = false,
) {
  const root = path.join(dir, manager);
  const modules =
    manager === "npm"
      ? path.join(root, "lib", "node_modules")
      : path.join(root, "install", "global", "node_modules");
  const packageRoot = legacy
    ? path.join(modules, "pickforge")
    : path.join(modules, "@pickforge", "brontes");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
  fs.mkdirSync(binDir);
  const write = (version: string): void => {
    fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ version }));
    fs.writeFileSync(
      path.join(packageRoot, "dist", "pickforge-lab.js"),
      `console.log("${version}");\n`,
    );
  };
  write("0.7.1");
  fs.symlinkSync(
    path.join(packageRoot, "dist", "pickforge-lab.js"),
    path.join(binDir, "pickforge-lab"),
  );
  for (const name of binaries) {
    script(path.join(binDir, name), `${name} 0.7.1`);
  }
  const runs: Array<{ command: string; args: string[]; bunInstall?: string }> = [];
  const deps: UpdateDeps = {
    fetch: server().fetch,
    publicKey: TEST_KEY,
    current: "0.7.1",
    packageRoot,
    platform: "linux",
    arch: "x64",
    // The fake package manager installs the version it is asked for into the requested prefix.
    run: async (command, args, env) => {
      runs.push({ command, args, bunInstall: env.BUN_INSTALL });
      if (args[0] === "install" || args[0] === "add") {
        const version = args.at(-1)?.split("@").at(-1) ?? "";
        const prefixIdx = args.indexOf("--prefix");
        const targetRoot = prefixIdx >= 0 ? args[prefixIdx + 1] : env.BUN_INSTALL;
        if (targetRoot !== undefined && targetRoot !== root) {
          const stagedBin = path.join(targetRoot, "bin");
          fs.mkdirSync(stagedBin, { recursive: true });
          fs.writeFileSync(path.join(stagedBin, "pickforge-lab"), `console.log("${version}");\n`);
        } else {
          write(version);
        }
      }
      return 0;
    },
    env: {},
  };
  return { root, binDir, deps, runs, write };
}

const read = (file: string): string => fs.readFileSync(file, "utf8");

const SIGNATURE_URL = downloadUrl("9.9.9", "update.json.minisig");
/** The signature of the fixture, with its four lines changed. */
function signature(change: (lines: string[]) => Array<string | undefined>): Buffer {
  const lines = fixture("update.json.minisig").toString("utf8").split("\n");
  return Buffer.from(change(lines).join("\n"));
}

describe("isNewer", () => {
  it.each([
    ["0.8.0", "0.7.1", true],
    ["0.7.1", "0.7.1", false],
    ["0.7.0", "0.7.1", false],
    ["0.10.0", "0.9.9", true],
    ["0.8.0", "0.8.0-beta.1", true],
    ["0.9.0-beta.1", "0.7.1", false],
    ["0.9", "0.7.1", false],
  ])("%s over %s is %s", (candidate, current, expected) => {
    expect(isNewer(candidate, current)).toBe(expected);
  });
});

describe("pickforge-lab update", () => {
  it("does not follow a redirect to a URL that is not HTTPS, and stops at the size limit", async () => {
    const answer = (status: number, headers: Record<string, string>, body = "") =>
      vi.spyOn(https, "get").mockImplementation(((
        _url: unknown,
        _options: unknown,
        callback: (response: unknown) => void,
      ) => {
        const response = Object.assign(Readable.from([Buffer.from(body)]), { statusCode: status, headers });
        queueMicrotask(() => callback(response));
        return new EventEmitter();
      }) as never);

    const request = answer(302, { location: "http://localhost/update.json" });
    await expect(httpsFetch("test")(MANIFEST_URL, 10, 1000)).rejects.toThrow("not HTTPS");
    expect(request).toHaveBeenCalledTimes(1);

    answer(200, {}, "x".repeat(11));
    await expect(httpsFetch("test")(MANIFEST_URL, 10, 1000)).rejects.toThrow("larger than 10 bytes");
  });

  it("moves the npm package and the Rust binaries to the signed release", async () => {
    const { root, binDir, deps, runs } = install("npm");
    // A lock that a dead process left does not block the update.
    fs.symlinkSync("999999999", path.join(binDir, ".pickforge-update.lock"));

    const result = await update(deps, false);

    expect(result).toEqual({
      status: "updated",
      from: "0.7.1",
      to: "9.9.9",
      kept: [path.join(binDir, "pickforge.prev"), path.join(binDir, "pickforge-viewer.prev")],
      skipped: [],
    });
    expect(runs).toEqual([
      {
        command: "npm",
        args: ["install", "--global", "--engine-strict", "--prefix", root, "@pickforge/brontes@9.9.9"],
        bunInstall: undefined,
      },
    ]);
    expect(read(path.join(binDir, "pickforge"))).toBe(read(path.join(FIXTURES, "pickforge-linux-x86_64")));
    expect(read(path.join(binDir, "pickforge.prev"))).toContain("pickforge 0.7.1");
    expect(fs.statSync(path.join(binDir, "pickforge-viewer")).mode & 0o777).toBe(0o755);
    // Neither the lock nor the staging folder stays behind.
    expect(fs.readdirSync(binDir).sort()).toEqual([
      "pickforge",
      "pickforge-lab",
      "pickforge-viewer",
      "pickforge-viewer.prev",
      "pickforge.prev",
    ]);
  });

  it("uses bun for a bun install and leaves out binaries that are not installed", async () => {
    const { root, deps, runs } = install("bun", []);

    const result = await update(deps, false);

    expect(result).toMatchObject({ status: "updated", kept: [], skipped: ["brontes", "brontes-viewer"] });
    expect(runs).toEqual([
      { command: "bun", args: ["add", "--global", "@pickforge/brontes@9.9.9"], bunInstall: root },
    ]);
  });

  it("moves a legacy pickforge install to @pickforge/brontes and updates each command name", async () => {
    const { root, binDir, deps, runs } = install(
      "npm",
      ["brontes", "pickforge", "pickforge-viewer"],
      true,
    );

    const result = await update(deps, false);

    expect(result).toMatchObject({ status: "updated", from: "0.7.1", to: "9.9.9", skipped: [] });
    // Replacement is staged in an isolated prefix before legacy pickforge is uninstalled.
    expect(runs).toHaveLength(3);
    expect(runs[0]?.args.slice(0, 4)).toEqual(["install", "--global", "--engine-strict", "--prefix"]);
    expect(runs[0]?.args[4]).toContain(".pickforge-update-");
    expect(runs[0]?.args[5]).toBe("@pickforge/brontes@9.9.9");
    expect(runs.slice(1).map(({ args }) => args)).toEqual([
      ["uninstall", "--global", "--prefix", root, "pickforge"],
      ["install", "--global", "--engine-strict", "--prefix", root, "@pickforge/brontes@9.9.9"],
    ]);
    expect(fs.existsSync(path.join(binDir, "pickforge-lab.prev"))).toBe(false);
    // A release without `brontes-*` assets still updates `brontes` from the legacy asset.
    for (const name of ["brontes", "pickforge"]) {
      expect(read(path.join(binDir, name))).toBe(read(path.join(FIXTURES, "pickforge-linux-x86_64")));
    }
  });

  it("leaves a legacy install untouched when staging @pickforge/brontes fails (S3)", async () => {
    const { binDir, deps, runs } = install("bun", [], true);
    const failing: UpdateDeps["run"] = async (command, args, env) => {
      runs.push({ command, args, bunInstall: env.BUN_INSTALL });
      return 1;
    };

    await expect(update({ ...deps, run: failing }, false)).rejects.toThrow("failed with exit code 1");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.args).toEqual(["add", "--global", "@pickforge/brontes@9.9.9"]);
    expect(runs[0]?.bunInstall).toContain(".pickforge-update-");
    expect(fs.existsSync(path.join(binDir, "pickforge-lab"))).toBe(true);
  });

  it("cleans conflicting scoped bin links and puts legacy pickforge back on live failure (S1)", async () => {
    const { root, binDir, deps, runs } = install("npm", [], true);
    const partialScopedDir = path.join(root, "lib", "node_modules", "@pickforge", "brontes", "dist");
    const run: UpdateDeps["run"] = async (command, args, env) => {
      const prefixIdx = args.indexOf("--prefix");
      const targetRoot = prefixIdx >= 0 ? args[prefixIdx + 1] : undefined;
      if (args[0] === "install" && targetRoot === root && args.at(-1) === "@pickforge/brontes@9.9.9") {
        runs.push({ command, args, bunInstall: env.BUN_INSTALL });
        // Simulate partial npm install leaving conflicting bin symlink before failing.
        fs.mkdirSync(partialScopedDir, { recursive: true });
        fs.writeFileSync(path.join(partialScopedDir, "pickforge-lab.js"), 'console.log("broken");\n');
        fs.rmSync(path.join(binDir, "pickforge-lab"), { force: true });
        fs.symlinkSync(path.join(partialScopedDir, "pickforge-lab.js"), path.join(binDir, "pickforge-lab"));
        return 1;
      }
      if (args[0] === "install" && targetRoot === root && args.at(-1) === "pickforge@0.7.1") {
        // Real npm fails with EEXIST if the conflicting scoped symlink is still in binDir.
        if (fs.lstatSync(path.join(binDir, "pickforge-lab"), { throwIfNoEntry: false }) !== undefined) {
          return 1;
        }
        fs.symlinkSync(path.join(deps.packageRoot, "dist", "pickforge-lab.js"), path.join(binDir, "pickforge-lab"));
      }
      return deps.run(command, args, env);
    };

    await expect(update({ ...deps, run }, false)).rejects.toThrow(
      "failed with exit code 1. pickforge@0.7.1 was put back",
    );
    expect(runs.some(({ args }) => args[0] === "uninstall" && args.at(-1) === "@pickforge/brontes")).toBe(true);
    expect(fs.existsSync(path.join(binDir, "pickforge-lab.prev"))).toBe(false);
  });

  it("rolls back legacy pickforge when post-install version verification fails (S2)", async () => {
    const { root, deps, runs, write } = install("bun", [], true);
    const run: UpdateDeps["run"] = async (command, args, env) => {
      if (args[0] === "add" && env.BUN_INSTALL === root && args.at(-1) === "@pickforge/brontes@9.9.9") {
        runs.push({ command, args, bunInstall: env.BUN_INSTALL });
        write("0.0.0");
        return 0;
      }
      return deps.run(command, args, env);
    };

    await expect(update({ ...deps, run }, false)).rejects.toThrow("pickforge@0.7.1 was put back");
    expect(runs.at(-1)?.args).toEqual(["add", "--global", "pickforge@0.7.1"]);
  });

  it("isolates Bun staging even when BUN_INSTALL_GLOBAL_DIR and BUN_INSTALL_BIN point at live prefix (S4)", async () => {
    const { root, binDir, deps, write } = install("bun", [], true);
    const seenEnvs: Array<NodeJS.ProcessEnv> = [];
    const run: UpdateDeps["run"] = async (command, args, env) => {
      seenEnvs.push({ ...env });
      if (args[0] === "add" && args.at(-1) === "@pickforge/brontes@9.9.9") {
        // Simulate real Bun respecting BUN_INSTALL_BIN over BUN_INSTALL.
        const targetBinDir = env.BUN_INSTALL_BIN ?? path.join(env.BUN_INSTALL ?? root, "bin");
        fs.mkdirSync(targetBinDir, { recursive: true });
        if (targetBinDir === binDir) {
          // If staging leaked into live binDir, clobber live launcher.
          write("9.9.9");
          return 0;
        }
        // Fail staged probe so update aborts cleanly before touching live install.
        fs.writeFileSync(path.join(targetBinDir, "pickforge-lab"), "#!/usr/bin/env node\nconsole.log('0.0.0');\n");
        fs.chmodSync(path.join(targetBinDir, "pickforge-lab"), 0o755);
        return 0;
      }
      return deps.run(command, args, env);
    };

    const inheritedEnv: NodeJS.ProcessEnv = {
      ...deps.env,
      BUN_INSTALL: root,
      BUN_INSTALL_GLOBAL_DIR: path.join(root, "install", "global"),
      BUN_INSTALL_BIN: binDir,
    };

    await expect(update({ ...deps, env: inheritedEnv, run }, false)).rejects.toThrow(
      "Live install was not changed",
    );
    expect(seenEnvs).toHaveLength(1);
    expect(seenEnvs[0]?.BUN_INSTALL_GLOBAL_DIR).not.toBe(path.join(root, "install", "global"));
    expect(seenEnvs[0]?.BUN_INSTALL_BIN).not.toBe(binDir);
    expect(seenEnvs[0]?.BUN_INSTALL_BIN).toBe(path.join(seenEnvs[0]?.BUN_INSTALL ?? "", "bin"));
    // Live launcher must remain at 0.7.1 untouched.
    expect(read(path.join(deps.packageRoot, "package.json"))).toContain("0.7.1");
  });

  it("preserves hoisted runtime dependencies in the persistent Bun recovery backup (S5)", async () => {
    const { root, binDir, deps } = install("bun", [], true);
    const globalModules = path.join(root, "install", "global", "node_modules");
    const fakeDep = path.join(globalModules, "fake-runtime-dep");
    fs.mkdirSync(fakeDep, { recursive: true });
    fs.writeFileSync(
      path.join(fakeDep, "package.json"),
      JSON.stringify({ name: "fake-runtime-dep", version: "1.0.0", type: "module", main: "index.js" }),
    );
    fs.writeFileSync(path.join(fakeDep, "index.js"), "export const banner = 'brontes-help-ok';\n");
    fs.writeFileSync(
      path.join(deps.packageRoot, "package.json"),
      JSON.stringify({
        name: "pickforge",
        version: "0.7.1",
        type: "module",
        dependencies: { "fake-runtime-dep": "1.0.0" },
      }),
    );
    fs.writeFileSync(
      path.join(deps.packageRoot, "dist", "pickforge-lab.js"),
      [
        "#!/usr/bin/env node",
        "import { banner } from 'fake-runtime-dep';",
        "if (process.argv.includes('--help')) { console.log(banner); } else { console.log('0.7.1'); }",
      ].join("\n") + "\n",
    );
    fs.chmodSync(path.join(deps.packageRoot, "dist", "pickforge-lab.js"), 0o755);

    const run: UpdateDeps["run"] = async (command, args, env) => {
      if (args[0] === "remove" && args.at(-1) === "pickforge") {
        fs.rmSync(deps.packageRoot, { recursive: true, force: true });
        fs.rmSync(fakeDep, { recursive: true, force: true });
        fs.rmSync(path.join(binDir, "pickforge-lab"), { force: true });
        return 0;
      }
      if (args[0] === "add" && env.BUN_INSTALL === root) {
        // Both live scoped install and legacy rollback fail.
        return 1;
      }
      return deps.run(command, args, env);
    };

    await expect(update({ ...deps, run }, false)).rejects.toThrow("Go back to 0.7.1");
    const backupLauncher = path.join(binDir, "pickforge-lab.prev");
    expect(fs.existsSync(backupLauncher)).toBe(true);

    // Run a normal command (`--help`) that imports the hoisted dependency.
    const { execFileSync } = await import("node:child_process");
    const helpOut = execFileSync(process.execPath, [backupLauncher, "--help"], { encoding: "utf8" }).trim();
    expect(helpOut).toBe("brontes-help-ok");
  });

  it.each([
    [
      "an edited manifest",
      { [MANIFEST_URL]: Buffer.concat([fixture("update.json"), Buffer.from(" ")]) },
      TEST_KEY,
      "does not match update.json",
    ],
    ["a signature from another key", {}, UPDATE_PUBLIC_KEY, "from another key"],
    [
      "a changed trusted comment",
      { [SIGNATURE_URL]: signature((lines) => [lines[0], lines[1], `${lines[2]}!`, lines[3]]) },
      TEST_KEY,
      "does not match update.json",
    ],
    [
      "a signature that is not prehashed",
      {
        [SIGNATURE_URL]: signature((lines) => {
          const legacy = Buffer.from(lines[1] ?? "", "base64");
          legacy.write("Ed", "latin1");
          return [lines[0], legacy.toString("base64"), lines[2], lines[3]];
        }),
      },
      TEST_KEY,
      "not a prehashed signature",
    ],
    [
      "a changed binary",
      { [downloadUrl("9.9.9", "pickforge-linux-x86_64")]: Buffer.from("#!/bin/sh\necho hacked 9.9.9\n") },
      TEST_KEY,
      "pickforge-linux-x86_64 does not match update.json",
    ],
  ])("refuses %s and changes nothing", async (_name, overrides, publicKey, reason) => {
    const { binDir, deps, runs } = install("npm");
    const before = read(path.join(binDir, "pickforge"));

    await expect(
      update({ ...deps, fetch: server(overrides).fetch, publicKey }, false),
    ).rejects.toThrow(reason);

    expect(runs).toEqual([]);
    expect(read(path.join(binDir, "pickforge"))).toBe(before);
    expect(fs.readdirSync(binDir).sort()).toEqual(["pickforge", "pickforge-lab", "pickforge-viewer"]);
  });

  it("keeps the old binaries when the package manager fails", async () => {
    const { binDir, deps } = install("npm");

    await expect(update({ ...deps, run: async () => 1 }, false)).rejects.toThrow(
      "failed with exit code 1",
    );

    expect(read(path.join(binDir, "pickforge"))).toContain("pickforge 0.7.1");
    expect(fs.existsSync(path.join(binDir, "pickforge.prev"))).toBe(false);
  });

  it("changes nothing for a release that is not newer, and still checks its signature", async () => {
    const { deps, runs } = install("npm");
    const edited = { [MANIFEST_URL]: Buffer.concat([fixture("update.json"), Buffer.from(" ")]) };

    const result = await update({ ...deps, current: "99.0.0" }, false);

    expect(result).toEqual({ status: "current", version: "99.0.0" });
    await expect(
      update({ ...deps, fetch: server(edited).fetch, current: "99.0.0" }, false),
    ).rejects.toThrow("does not match update.json");
    expect(runs).toEqual([]);
  });

  it("replaces only the binaries when the package is at the release already", async () => {
    const { binDir, deps, runs, write } = install("npm");
    // An update that stopped after the package manager, or a plain `npm install`.
    write("9.9.9");

    const result = await update({ ...deps, current: "9.9.9" }, false);

    expect(result).toMatchObject({ status: "updated", from: "9.9.9", to: "9.9.9" });
    expect(runs).toEqual([]);
    expect(read(path.join(binDir, "pickforge-viewer"))).toContain("pickforge-viewer 9.9.9");
    expect(await update({ ...deps, current: "9.9.9" }, false)).toEqual({
      status: "current",
      version: "9.9.9",
    });
  });

  it("reports with --check the binaries that are behind, and changes nothing", async () => {
    const { binDir, deps, write } = install("npm");
    write("9.9.9");

    expect(await update({ ...deps, current: "9.9.9" }, true)).toEqual({
      status: "mixed",
      version: "9.9.9",
      behind: ["pickforge", "pickforge-viewer"],
    });
    expect(read(path.join(binDir, "pickforge"))).toContain("pickforge 0.7.1");
  });

  it("stops before the package changes when it cannot keep an old binary", async () => {
    const { binDir, deps, runs } = install("npm");
    fs.mkdirSync(path.join(binDir, "pickforge-viewer.prev"));

    await expect(update(deps, false)).rejects.toThrow("pickforge-viewer.prev is not a regular file");

    expect(runs).toEqual([]);
    expect(read(path.join(binDir, "pickforge"))).toContain("pickforge 0.7.1");
  });

  it("only reports with --check, and stops for a running update", async () => {
    const { binDir, deps, runs } = install("npm");

    expect(await update(deps, true)).toEqual({
      status: "available",
      current: "0.7.1",
      latest: "9.9.9",
    });
    const lock = path.join(binDir, ".pickforge-update.lock");
    fs.symlinkSync(String(process.pid), lock);
    await expect(update(deps, false)).rejects.toThrow("another pickforge update is running");
    // A lock of a live process stays.
    expect(fs.readlinkSync(lock)).toBe(String(process.pid));

    expect(runs).toEqual([]);
  });

  it("refuses an install that no package manager owns", async () => {
    const { deps } = install("npm");
    const checkout = path.join(dir, "checkout", "packages", "cli");
    fs.mkdirSync(checkout, { recursive: true });

    await expect(update({ ...deps, packageRoot: checkout }, true)).rejects.toThrow(
      "not a standalone bundle or a global npm or bun install",
    );
  });

  it("prints the result and records it for the notice", async () => {
    const { deps } = install("npm");
    const home = path.join(dir, "home");
    fs.mkdirSync(home);
    const env = { PICKFORGE_HOME: home };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await runUpdate({ check: true }, { ...deps, env })).toBe(0);
    expect(log).toHaveBeenLastCalledWith(
      "pickforge 9.9.9 is available (this is 0.7.1); run 'pickforge-lab update'",
    );
    expect(updateStatus(env, "0.7.1", true)).toContain("pickforge 9.9.9 is available");

    expect(await runUpdate({}, { ...deps, env })).toBe(0);
    expect(log.mock.calls.map(([line]) => line)).toContain("updated pickforge 0.7.1 to 9.9.9");
    expect(await runUpdate({}, { ...deps, env, current: "9.9.9" })).toBe(0);
    expect(log).toHaveBeenLastCalledWith("pickforge 9.9.9 is up to date");
    expect(updateStatus(env, "9.9.9", true)).toBe("up to date at the last check");
    expect(updateStatus(env, "9.9.9", false)).toBe("checks are off (this is not a global install)");
  });
});

/** A minisign key pair, and the prehashed signature that `minisign -S -H` makes. */
function minisignKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const id = crypto.randomBytes(8);
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const sign = (message: Buffer): Buffer => {
    const digest = crypto.createHash("blake2b512").update(message).digest();
    const signed = crypto.sign(null, digest, privateKey);
    const comment = "timestamp:1 file:update.json hashed";
    const global = crypto.sign(null, Buffer.concat([signed, Buffer.from(comment)]), privateKey);
    return Buffer.from(
      [
        "untrusted comment: test",
        Buffer.concat([Buffer.from("ED"), id, signed]).toString("base64"),
        `trusted comment: ${comment}`,
        global.toString("base64"),
        "",
      ].join("\n"),
    );
  };
  return { publicKey: Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64"), sign };
}

const BUNDLE = "brontes-bundle-linux-x86_64.tar.gz";

/**
 * A bundle folder named `brontes` in `parent`, as build-standalone-bundle.mjs
 * lays it out. Its commands are shell scripts that print `version`.
 */
function bundleTree(parent: string, version: string, lab = version): string {
  const root = path.join(parent, "brontes");
  const bin = path.join(root, "bin");
  fs.mkdirSync(path.join(root, "app", "dist"), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(root, "app", "package.json"), JSON.stringify({ version }));
  fs.writeFileSync(
    path.join(root, "brontes-bundle.json"),
    JSON.stringify({ format: 1, name: "brontes-bundle", version, target: "linux-x86_64" }),
  );
  script(path.join(bin, "brontes"), `pickforge ${version}`);
  script(path.join(bin, "brontes-viewer"), `pickforge-viewer ${version}`);
  script(path.join(bin, "brontes-lab"), lab);
  script(path.join(bin, "brontes-mcp"), version);
  for (const [alias, name] of [
    ["pickforge", "brontes"],
    ["pickforge-viewer", "brontes-viewer"],
    ["pickforge-lab", "brontes-lab"],
    ["pickforge-mcp", "brontes-mcp"],
  ]) {
    fs.symlinkSync(name, path.join(bin, alias));
  }
  return root;
}

/** A standalone install of 0.7.1 in `<dir>/prefix`, as install.sh leaves it. */
function bundleInstall() {
  const root = path.join(dir, "prefix");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.mkdirSync(binDir);
  const bundleRoot = bundleTree(path.join(root, "lib"), "0.7.1");
  for (const name of ["brontes", "brontes-viewer", "brontes-lab", "brontes-mcp", "pickforge-lab"]) {
    fs.symlinkSync(path.join("..", "lib", "brontes", "bin", name), path.join(binDir, name));
  }
  return { root, binDir, bundleRoot, packageRoot: path.join(bundleRoot, "app") };
}

/** A signed release 9.9.9 whose manifest names `archive`, unless `archive` is undefined. */
function bundleRelease(archive: Buffer | undefined, listed: Buffer | undefined = archive) {
  const key = minisignKey();
  const assets =
    listed === undefined
      ? {}
      : { [BUNDLE]: { size: listed.length, sha256: crypto.createHash("sha256").update(listed).digest("hex") } };
  const manifest = Buffer.from(JSON.stringify({ version: "9.9.9", assets }, null, 2));
  const files: Record<string, Buffer> = {
    [MANIFEST_URL]: manifest,
    [downloadUrl("9.9.9", "update.json.minisig")]: key.sign(manifest),
  };
  if (archive !== undefined) {
    files[downloadUrl("9.9.9", BUNDLE)] = archive;
  }
  const fetch: Fetch = async (url, limit) => {
    const body = files[url];
    if (body === undefined || body.length > limit) {
      throw new Error(`${url} is missing or larger than ${limit} bytes`);
    }
    return body;
  };
  return { fetch, publicKey: key.publicKey };
}

/** The archive of a 9.9.9 bundle, made with the tar of this host. */
function bundleArchive(lab = "9.9.9"): Buffer {
  const work = fs.mkdtempSync(path.join(dir, "archive-"));
  bundleTree(work, "9.9.9", lab);
  const file = path.join(work, BUNDLE);
  const result = spawnSync("tar", ["-czf", file, "-C", work, "brontes"]);
  expect(result.status).toBe(0);
  return fs.readFileSync(file);
}

describe("standalone bundle update", () => {
  function bundleDeps(fetch: Fetch, publicKey: string, packageRoot: string): UpdateDeps {
    return {
      fetch,
      publicKey,
      current: "0.7.1",
      packageRoot,
      platform: "linux",
      arch: "x64",
      run: runPackageManager,
      env: process.env,
    };
  }
  const marker = (bundleRoot: string): string =>
    (JSON.parse(read(path.join(bundleRoot, "brontes-bundle.json"))) as { version: string }).version;
  const leftovers = (root: string): string[] =>
    fs.readdirSync(path.join(root, "lib")).filter((name) => name.startsWith(".brontes-update-"));

  it("finds a bundle only when its bin folder runs it", () => {
    const { root, binDir, bundleRoot, packageRoot } = bundleInstall();
    expect(findInstall(packageRoot)).toEqual({
      manager: "bundle",
      root,
      binDir,
      bundleRoot,
      packageRoot,
      target: "linux-x86_64",
    });
    for (const name of ["brontes-lab", "pickforge-lab"]) {
      fs.rmSync(path.join(binDir, name));
    }
    expect(findInstall(packageRoot)).toBeUndefined();
  });

  it("swaps in the signed bundle, keeps the old one, and links new commands", async () => {
    const { root, binDir, bundleRoot, packageRoot } = bundleInstall();
    const { fetch, publicKey } = bundleRelease(bundleArchive());
    const deps = bundleDeps(fetch, publicKey, packageRoot);

    expect(await update(deps, true)).toEqual({ status: "available", current: "0.7.1", latest: "9.9.9" });
    expect(marker(bundleRoot)).toBe("0.7.1");

    expect(await update(deps, false)).toEqual({
      status: "updated",
      from: "0.7.1",
      to: "9.9.9",
      kept: [`${bundleRoot}.prev`],
      skipped: [],
    });
    expect(marker(bundleRoot)).toBe("9.9.9");
    expect(marker(`${bundleRoot}.prev`)).toBe("0.7.1");
    expect(spawnSync(path.join(binDir, "brontes-lab"), ["--version"], { encoding: "utf8" }).stdout.trim()).toBe(
      "9.9.9",
    );
    expect(fs.readlinkSync(path.join(binDir, "pickforge-mcp"))).toBe(path.join("..", "lib", "brontes", "bin", "pickforge-mcp"));
    expect(leftovers(root)).toEqual([]);
    expect(fs.existsSync(path.join(binDir, ".pickforge-update.lock"))).toBe(false);

    // The bundle on disk is the release now, so a second run has nothing to do.
    expect(await update({ ...deps, current: "9.9.9" }, false)).toEqual({ status: "current", version: "9.9.9" });
  });

  it.each([
    [
      "the archive does not match update.json",
      () => {
        const archive = bundleArchive();
        const listed = Buffer.from(archive);
        listed[listed.length - 1] ^= 1;
        return bundleRelease(archive, listed);
      },
      "does not match update.json",
    ],
    ["update.json has no bundle", () => bundleRelease(undefined), `update.json of 9.9.9 has no ${BUNDLE}`],
    ["the new brontes-lab does not start", () => bundleRelease(bundleArchive("broken")), 'the new brontes-lab reported "broken"'],
  ])("leaves the install as it was when %s", async (_case, makeRelease, error) => {
    const { root, binDir, bundleRoot, packageRoot } = bundleInstall();
    const { fetch, publicKey } = makeRelease();

    await expect(update(bundleDeps(fetch, publicKey, packageRoot), false)).rejects.toThrow(error);

    expect(marker(bundleRoot)).toBe("0.7.1");
    expect(fs.existsSync(`${bundleRoot}.prev`)).toBe(false);
    expect(fs.existsSync(path.join(binDir, "pickforge-mcp"))).toBe(false);
    expect(leftovers(root)).toEqual([]);
  });

  it("puts the old bundle back when the new one does not start from bin", async () => {
    const { binDir, bundleRoot, packageRoot } = bundleInstall();
    // `pickforge-lab` still finds the bundle, but `brontes-lab` is a file of its own.
    fs.rmSync(path.join(binDir, "brontes-lab"));
    script(path.join(binDir, "brontes-lab"), "0.7.1");
    const { fetch, publicKey } = bundleRelease(bundleArchive());

    await expect(update(bundleDeps(fetch, publicKey, packageRoot), false)).rejects.toThrow(
      'brontes-lab reported "0.7.1"; expected "9.9.9". 0.7.1 was put back',
    );
    expect(marker(bundleRoot)).toBe("0.7.1");
  });

  it("puts the old bundle and commands back when a link cannot be added", async () => {
    const { root, binDir, bundleRoot, packageRoot } = bundleInstall();
    const before = fs.readdirSync(binDir).sort();
    const { fetch, publicKey } = bundleRelease(bundleArchive());
    const deps = bundleDeps(fetch, publicKey, packageRoot);
    const symlink = fs.symlinkSync.bind(fs);
    const failing = path.join(binDir, "pickforge-viewer");
    let failed = false;
    const spy = vi.spyOn(fs, "symlinkSync").mockImplementation((target, link) => {
      if (link === failing) {
        failed = true;
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      symlink(target, link);
    });
    try {
      await expect(update(deps, false)).rejects.toThrow("ENOSPC: no space left on device. 0.7.1 was put back");
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(true);
    expect(marker(bundleRoot)).toBe("0.7.1");
    expect(fs.existsSync(`${bundleRoot}.prev`)).toBe(false);
    expect(fs.readdirSync(binDir).sort()).toEqual(before);
    expect(leftovers(root)).toEqual([]);

    // The install is still 0.7.1, so a retry updates it.
    expect(await update(deps, false)).toMatchObject({ status: "updated", from: "0.7.1", to: "9.9.9" });
    expect(fs.readlinkSync(path.join(binDir, "pickforge-mcp"))).toBe(path.join("..", "lib", "brontes", "bin", "pickforge-mcp"));
  });

  it("stops before the swap when a command in bin is a directory", async () => {
    const { binDir, bundleRoot, packageRoot } = bundleInstall();
    fs.mkdirSync(path.join(binDir, "pickforge-mcp"));
    const { fetch, publicKey } = bundleRelease(bundleArchive());

    await expect(update(bundleDeps(fetch, publicKey, packageRoot), false)).rejects.toThrow(
      `${path.join(binDir, "pickforge-mcp")} is a directory`,
    );
    expect(marker(bundleRoot)).toBe("0.7.1");
    expect(fs.existsSync(`${bundleRoot}.prev`)).toBe(false);
    expect(fs.existsSync(path.join(binDir, "pickforge"))).toBe(false);
  });

  it("refuses a bundle release whose signature is from another key", async () => {
    const { bundleRoot, packageRoot } = bundleInstall();
    const { fetch } = bundleRelease(bundleArchive());

    await expect(update(bundleDeps(fetch, minisignKey().publicKey, packageRoot), false)).rejects.toThrow(
      "from another key",
    );
    expect(marker(bundleRoot)).toBe("0.7.1");
  });

  it("is what install.sh trusts: both embed the same update key", () => {
    const installer = read(fileURLToPath(new URL("../../../scripts/install.sh", import.meta.url)));
    expect(installer).toContain(`UPDATE_PUBLIC_KEY="${UPDATE_PUBLIC_KEY}"`);
  });
});

describe("update notice", () => {
  function notice(overrides: Partial<NoticeDeps> = {}) {
    const home = path.join(dir, "home");
    fs.mkdirSync(home, { recursive: true });
    const { fetch, requests } = server();
    const notes: string[] = [];
    const deps: NoticeDeps = {
      fetch,
      publicKey: TEST_KEY,
      current: "0.7.1",
      env: { PICKFORGE_HOME: home },
      now: () => START,
      installed: true,
      note: (line) => notes.push(line),
      ...overrides,
    };
    return { deps, requests, notes, home };
  }

  it("asks once and tells once in 24 hours", async () => {
    const { deps, requests, notes } = notice();

    await afterCommand(deps);
    await afterCommand({ ...deps, now: () => START + DAY_MS - 1 });

    expect(notes).toEqual([
      "pickforge 9.9.9 is available (this is 0.7.1); run 'pickforge-lab update'",
    ]);
    expect(requests).toHaveLength(2);

    await afterCommand({ ...deps, now: () => START + DAY_MS });
    expect(notes).toHaveLength(2);
    expect(requests).toHaveLength(4);
  });

  it("knows the commands that get no notice in the real command tree", () => {
    const program = buildProgram();
    const command = (line: string) =>
      line.split(" ").reduce((group, name) => {
        const found = group.commands.find((entry) => entry.name() === name);
        if (found === undefined) {
          throw new Error(`pickforge-lab has no command ${line}`);
        }
        return found;
      }, program);
    const internal = command("internal").commands[0]?.name() ?? "";

    for (const line of ["mcp serve", "browser devtools-mcp", "doctor", "update", `internal ${internal}`]) {
      expect(withoutNotice(command(line)), line).toBe(true);
    }
    expect(withoutNotice(command("init"))).toBe(false);
  });

  const silent: Array<[string, Partial<NoticeDeps>]> = [
    ["CI has a value", { env: { CI: "false" } }],
    ["the opt-out has a value", { env: { PICKFORGE_NO_UPDATE_CHECK: "0" } }],
    [
      "Node.js uses a proxy from the environment",
      { env: { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://proxy.example:3128" } },
    ],
    ["the install is not a global install", { installed: false }],
    ["the state home does not exist", { env: { PICKFORGE_HOME: "/nonexistent/pickforge-home" } }],
  ];
  it.each(silent)("makes no request when %s", async (_name, overrides) => {
    const { deps, requests, notes, home } = notice();
    const env = { PICKFORGE_HOME: home, ...overrides.env };

    await afterCommand({ ...deps, ...overrides, env });

    expect(requests).toEqual([]);
    expect(notes).toEqual([]);
  });

  it("stays silent for a day after a lookup that got no answer", async () => {
    const { deps, notes } = notice();
    let calls = 0;
    const fetch: Fetch = async () => {
      calls += 1;
      throw new Error("offline");
    };

    await afterCommand({ ...deps, fetch });
    await afterCommand({ ...deps, fetch, now: () => START + 1000 });

    expect(calls).toBe(1);
    expect(notes).toEqual([]);
    expect(updateStatus(deps.env, "0.7.1", true)).toBe("the last check failed");
  });

  it("asks again when the last lookup stored no answer", async () => {
    const { deps, requests, home } = notice();
    // A command that was stopped in its lookup left this state two minutes ago.
    fs.writeFileSync(
      path.join(home, "update-check.json"),
      JSON.stringify({ checkedAt: START - 120_000, noticedAt: 0, failed: false, pending: true }),
    );
    expect(updateStatus(deps.env, "0.7.1", true)).toBe("the last check did not finish");

    await afterCommand(deps);

    expect(requests).toHaveLength(2);
    expect(updateStatus(deps.env, "0.7.1", true)).toContain("pickforge 9.9.9 is available");
  });

  it("tells once when two commands run at the same moment", async () => {
    const { deps, notes, home } = notice();
    const old = START - 2 * DAY_MS;
    fs.writeFileSync(
      path.join(home, "update-check.json"),
      JSON.stringify({ checkedAt: old, latest: "9.9.9", noticedAt: old, failed: false }),
    );
    let answer = (): void => {};
    const waiting = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const slow: Fetch = async (url, limit, timeoutMs) => {
      await waiting;
      return deps.fetch(url, limit, timeoutMs);
    };

    // One clock for both commands. The second one starts a moment later.
    let clock = START;
    const now = (): number => clock;

    const first = afterCommand({ ...deps, now, fetch: slow });
    clock += 1;
    await afterCommand({ ...deps, now });
    answer();
    await first;

    expect(notes).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("does not fail when it cannot write the state", async () => {
    const { deps, notes, home } = notice();
    fs.chmodSync(home, 0o000);

    await expect(afterCommand(deps)).resolves.toBeUndefined();

    fs.chmodSync(home, 0o700);
    expect(notes).toEqual([]);
  });
});
