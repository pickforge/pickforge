import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/update-manifest.mjs");
const BUNDLE = "brontes-bundle-linux-x86_64.tar.gz";
const BINARIES = [
  "linux-x86_64",
  "macos-arm64",
  "viewer-linux-x86_64",
].flatMap((target) => [`brontes-${target}`, `pickforge-${target}`]);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function asset(dir: string, name: string, body: string): void {
  fs.writeFileSync(path.join(dir, name), body);
  const sha256 = createHash("sha256").update(body).digest("hex");
  fs.writeFileSync(path.join(dir, `${name}.sha256`), `${sha256}  ${name}\n`);
}

/** A release folder with every Rust binary; the twins have the same bytes. */
function release(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brontes-update-manifest-"));
  roots.push(dir);
  for (const name of BINARIES) {
    asset(dir, name, `binary ${name.replace(/^pickforge/, "brontes")}\n`);
  }
  return dir;
}

function manifest(dir: string, ...flags: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, dir, "1.2.3", ...flags], { encoding: "utf8" });
  const file = path.join(dir, "update.json");
  const written = fs.existsSync(file)
    ? (JSON.parse(fs.readFileSync(file, "utf8")) as { version: string; assets: Record<string, unknown> })
    : undefined;
  return { status: result.status, stderr: result.stderr, written };
}

describe("update-manifest.mjs", () => {
  it("leaves the bundle out of a release that has none, as older releases did", () => {
    const { status, written } = manifest(release());
    expect(status).toBe(0);
    expect(written?.version).toBe("1.2.3");
    expect(Object.keys(written?.assets ?? {}).sort()).toEqual([...BINARIES].sort());
  });

  it("puts the standalone bundle in with its size and SHA-256", () => {
    const dir = release();
    asset(dir, BUNDLE, "bundle bytes");
    const { status, written } = manifest(dir, "--require-bundle");
    expect(status).toBe(0);
    expect(written?.assets[BUNDLE]).toEqual({
      size: "bundle bytes".length,
      sha256: createHash("sha256").update("bundle bytes").digest("hex"),
    });
  });

  it("stops a release run without the bundle, or with a bundle that does not match its checksum", () => {
    const missing = manifest(release(), "--require-bundle");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`${BUNDLE} is missing`);
    expect(missing.written).toBeUndefined();

    const dir = release();
    asset(dir, BUNDLE, "bundle bytes");
    fs.writeFileSync(path.join(dir, BUNDLE), "other bytes");
    const changed = manifest(dir);
    expect(changed.status).toBe(1);
    expect(changed.stderr).toContain(`does not match ${BUNDLE}.sha256`);
  });

  it("refuses an unknown flag", () => {
    const { status, stderr } = manifest(release(), "--bundle");
    expect(status).toBe(1);
    expect(stderr).toContain("usage:");
  });
});
