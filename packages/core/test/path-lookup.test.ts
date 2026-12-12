import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPathLookupCache,
  findOnPath,
  PATH_CACHE_REVALIDATE_MS,
} from "../src/path-lookup.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeExec(dir: string, name: string, mode = 0o755): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n", { mode });
  return filePath;
}

function backdateDir(dir: string, wallNowMs: number, offsetMs = 5_000): void {
  const past = new Date(wallNowMs - offsetMs);
  fs.utimesSync(dir, past, past);
}

afterEach(() => {
  vi.restoreAllMocks();
  clearPathLookupCache();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("findOnPath", () => {
  it("resolves executables, handles empty inputs, and serves hot hits with a single path check", () => {
    const dir = makeTempDir("pickforge-path-");
    const emptyDirs = Array.from({ length: 8 }, (_, idx) => makeTempDir(`pickforge-path-empty-${idx}-`));
    const tool = writeExec(dir, "my-tool");
    const env = { PATH: `${emptyDirs.join(path.delimiter)}${path.delimiter}${dir}${path.delimiter}${dir}${path.delimiter}` };

    expect(findOnPath("", env)).toBeNull();
    expect(findOnPath("my-tool", { PATH: "" })).toBeNull();
    expect(findOnPath("my-tool", env)).toBe(tool);

    const accessSpy = vi.spyOn(fs, "accessSync");
    expect(findOnPath("my-tool", env)).toBe(tool);
    // Warm hit validates only the cached binary instead of rescanning all preceding PATH dirs.
    expect(accessSpy).toHaveBeenCalledTimes(1);
    expect(accessSpy).toHaveBeenCalledWith(tool, fs.constants.X_OK);

    // Deleting a cached binary is detected immediately without waiting for TTL.
    fs.unlinkSync(tool);
    expect(findOnPath("my-tool", env)).toBeNull();
  });

  it("revalidates on a monotonic clock when binaries are added, chmodded, shadowed, or symlinks repaired", () => {
    const wallNow = Date.now();
    const first = makeTempDir("pickforge-path-a-");
    const second = makeTempDir("pickforge-path-b-");
    const targetDir = makeTempDir("pickforge-path-target-");
    const secondTool = writeExec(second, "swap-tool");
    const nonExec = writeExec(first, "chmod-tool", 0o644);
    const symlinkTarget = path.join(targetDir, "real-bin");
    const firstLink = path.join(first, "link-tool");
    fs.symlinkSync(symlinkTarget, firstLink);
    const secondLinkFallback = writeExec(second, "link-tool");
    backdateDir(first, wallNow, 10_000);
    backdateDir(second, wallNow, 10_000);
    const env = { PATH: `${first}${path.delimiter}${second}` };

    let monoNow = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => monoNow);
    // Move wall clock backward by 1 hour to confirm expiration uses monotonic time.
    let fakeWall = wallNow;
    vi.spyOn(Date, "now").mockImplementation(() => fakeWall);

    expect(findOnPath("swap-tool", env)).toBe(secondTool);
    expect(findOnPath("chmod-tool", env)).toBeNull();
    expect(findOnPath("link-tool", env)).toBe(secondLinkFallback);

    // Mutate in place WITHOUT changing dir mtimes: chmod +x and repair dangling symlink first.
    fs.chmodSync(nonExec, 0o755);
    writeExec(targetDir, "real-bin");
    fakeWall -= 3_600_000;
    monoNow += PATH_CACHE_REVALIDATE_MS + 1;

    expect(findOnPath("chmod-tool", env)).toBe(nonExec);
    expect(findOnPath("link-tool", env)).toBe(firstLink);

    // Now shadow swap-tool in the higher-priority dir and advance past monotonic TTL.
    const firstTool = writeExec(first, "swap-tool");
    monoNow += PATH_CACHE_REVALIDATE_MS + 1;
    expect(findOnPath("swap-tool", env)).toBe(firstTool);

    // Deleting and clearing cache immediately returns null.
    fs.unlinkSync(firstTool);
    fs.unlinkSync(secondTool);
    clearPathLookupCache();
    expect(findOnPath("swap-tool", env)).toBeNull();
  });

  it("never caches misses so newly installed binaries in existing directories appear immediately", () => {
    const dir = makeTempDir("pickforge-path-miss-");
    backdateDir(dir, Date.now(), 60_000);
    const env = { PATH: dir };

    expect(findOnPath("fresh-tool", env)).toBeNull();
    const created = writeExec(dir, "fresh-tool");
    expect(findOnPath("fresh-tool", env)).toBe(created);
  });

  it("keys relative PATH lookups by cwd and checks normalized paths even if raw dir is missing", () => {
    const base = makeTempDir("pickforge-path-rel-");
    const dirA = path.join(base, "a");
    const dirB = path.join(base, "b");
    const binA = path.join(dirA, "bin");
    const binB = path.join(dirB, "bin");
    fs.mkdirSync(binA, { recursive: true });
    fs.mkdirSync(binB, { recursive: true });
    writeExec(binA, "rel-tool");
    const past = new Date(Date.now() - 10_000);
    for (const d of [dirA, dirB, binA, binB]) fs.utimesSync(d, past, past);

    const prevCwd = process.cwd();
    try {
      process.chdir(dirA);
      expect(findOnPath("rel-tool", { PATH: "bin" })).toBe(path.join("bin", "rel-tool"));
      // Switching cwd without clearing the cache must immediately see the miss in dirB.
      process.chdir(dirB);
      expect(findOnPath("rel-tool", { PATH: "bin" })).toBeNull();
      process.chdir(dirA);
      expect(findOnPath("rel-tool", { PATH: "bin" })).toBe(path.join("bin", "rel-tool"));
    } finally {
      process.chdir(prevCwd);
    }

    // Raw entry with missing segment that normalizes onto an existing executable dir.
    const normalizedEntry = `${binA}${path.sep}missing-seg${path.sep}..`;
    expect(findOnPath("rel-tool", { PATH: normalizedEntry })).toBe(path.join(binA, "rel-tool"));

    // Removed cwd must fall back to an uncached scan instead of throwing ENOENT.
    const gone = makeTempDir("pickforge-path-gone-");
    try {
      process.chdir(gone);
      fs.rmSync(gone, { recursive: true, force: true });
      expect(findOnPath("rel-tool", { PATH: `${binA}${path.delimiter}.` })).toBe(
        path.join(binA, "rel-tool"),
      );
    } finally {
      process.chdir(prevCwd);
    }
  });
});
