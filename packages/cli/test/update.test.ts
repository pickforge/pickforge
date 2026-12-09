import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runUpdate } from "../src/commands/update.js";
import { update, type UpdateDeps } from "../src/update/install.js";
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

/** A global install of pickforge 0.7.1 in the layout of npm or bun. */
function install(manager: "npm" | "bun", binaries = ["pickforge", "pickforge-viewer"]) {
  const root = path.join(dir, manager);
  const modules =
    manager === "npm"
      ? path.join(root, "lib", "node_modules")
      : path.join(root, "install", "global", "node_modules");
  const packageRoot = path.join(modules, "pickforge");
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
    // The fake package manager installs the version it is asked for.
    run: async (command, args, env) => {
      runs.push({ command, args, bunInstall: env.BUN_INSTALL });
      write(args.at(-1)?.split("@")[1] ?? "");
      return 0;
    },
    env: {},
  };
  return { root, binDir, deps, runs };
}

const read = (file: string): string => fs.readFileSync(file, "utf8");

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
  it("refuses a URL that is not HTTPS before it sends a request", async () => {
    const request = vi.spyOn(globalThis, "fetch");

    await expect(httpsFetch("test")("http://localhost/update.json", 10, 1000)).rejects.toThrow(
      "not HTTPS",
    );

    expect(request).not.toHaveBeenCalled();
  });

  it("moves the npm package and the Rust binaries to the signed release", async () => {
    const { root, binDir, deps, runs } = install("npm");
    // A lock that a dead process left does not block the update.
    fs.writeFileSync(path.join(binDir, ".pickforge-update.lock"), "999999999");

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
        args: ["install", "--global", "--prefix", root, "pickforge@9.9.9"],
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

    expect(result).toMatchObject({ status: "updated", kept: [], skipped: ["pickforge", "pickforge-viewer"] });
    expect(runs).toEqual([
      { command: "bun", args: ["add", "--global", "pickforge@9.9.9"], bunInstall: root },
    ]);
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

  it("reads no signature and changes nothing for a version that is not newer", async () => {
    const { deps, runs } = install("npm");
    const { fetch, requests } = server();

    const result = await update({ ...deps, fetch, current: "99.0.0" }, false);

    expect(result).toEqual({ status: "current", version: "99.0.0" });
    expect(requests).toEqual([MANIFEST_URL]);
    expect(runs).toEqual([]);
  });

  it("only reports with --check, and waits for a running update", async () => {
    const { binDir, deps, runs } = install("npm");

    expect(await update(deps, true)).toEqual({
      status: "available",
      current: "0.7.1",
      latest: "9.9.9",
    });
    fs.writeFileSync(path.join(binDir, ".pickforge-update.lock"), String(process.pid));
    await expect(update(deps, false)).rejects.toThrow("another pickforge update is running");

    expect(runs).toEqual([]);
  });

  it("refuses an install that no package manager owns", async () => {
    const { deps } = install("npm");
    const checkout = path.join(dir, "checkout", "packages", "cli");
    fs.mkdirSync(checkout, { recursive: true });

    await expect(update({ ...deps, packageRoot: checkout }, true)).rejects.toThrow(
      "not a global npm or bun install",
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
    expect(updateStatus(env, "0.7.1")).toContain("pickforge 9.9.9 is available");

    expect(await runUpdate({}, { ...deps, env })).toBe(0);
    expect(log.mock.calls.map(([line]) => line)).toContain("updated pickforge 0.7.1 to 9.9.9");
    expect(await runUpdate({}, { ...deps, env, current: "9.9.9" })).toBe(0);
    expect(log).toHaveBeenLastCalledWith("pickforge 9.9.9 is the latest release");
    expect(updateStatus(env, "9.9.9")).toBe("up to date at the last check");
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
      now: 1_800_000_000_000,
      installed: true,
      note: (line) => notes.push(line),
      ...overrides,
    };
    return { deps, requests, notes, home };
  }

  it("asks once and tells once in 24 hours", async () => {
    const { deps, requests, notes } = notice();

    await afterCommand(deps);
    await afterCommand({ ...deps, now: deps.now + DAY_MS - 1 });

    expect(notes).toEqual([
      "pickforge 9.9.9 is available (this is 0.7.1); run 'pickforge-lab update'",
    ]);
    expect(requests).toHaveLength(2);

    await afterCommand({ ...deps, now: deps.now + DAY_MS });
    expect(notes).toHaveLength(2);
    expect(requests).toHaveLength(4);
  });

  const silent: Array<[string, Partial<NoticeDeps>]> = [
    ["CI has a value", { env: { CI: "false" } }],
    ["the opt-out has a value", { env: { PICKFORGE_NO_UPDATE_CHECK: "0" } }],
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
    await afterCommand({ ...deps, fetch, now: deps.now + 1000 });

    expect(calls).toBe(1);
    expect(notes).toEqual([]);
    expect(updateStatus(deps.env, "0.7.1")).toBe("the last check got no answer");
  });
});
