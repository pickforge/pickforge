#!/usr/bin/env node
// Builds brontes-bundle-linux-x86_64.tar.gz: a Brontes install that needs no
// Node.js, npm or bun on the host. It holds a pinned Bun runtime, the built CLI
// with its production dependencies, the Rust binaries and the launchers.
//
//   node scripts/build-standalone-bundle.mjs --out <dir>
//     [--tarball <npm tarball>]   default: npm pack of packages/cli
//     [--brontes <binary>]        default: target/release/brontes
//     [--viewer <binary>]         default: target/release/brontes-viewer
//     [--bun <binary>]            default: download the pinned Bun release
//     [--strip]                   strip the Rust binaries first
//
// Layout of the archive, which install.sh and `brontes-lab update` rely on:
//   brontes/brontes-bundle.json   marker: format, version, target, runtime
//   brontes/runtime/bun           the pinned Bun runtime
//   brontes/runtime/bunfig.toml   the only Bun config the launchers read
//   brontes/app/                  the npm package with node_modules
//   brontes/bin/                  Rust binaries, launchers and legacy names
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
export const TARGET = "linux-x86_64";
export const ASSET = `brontes-bundle-${TARGET}.tar.gz`;
// The Bun of the CI workflows. The baseline build also runs on CPUs without AVX2.
export const BUN_VERSION = "1.3.12";
const BUN_ZIP = "bun-linux-x64-baseline.zip";
const BUN_ZIP_SHA256 = "f8bb377a9ae93d44697ff91a2611164d2aedc9263415d623b0c3af24a6f55dab";
// Each launcher runs one entry of the CLI with the bundled Bun.
const LAUNCHERS = { "brontes-lab": "pickforge-lab.js", "brontes-mcp": "pickforge-mcp.js" };
// Legacy names that point at the new ones.
const ALIASES = {
  pickforge: "brontes",
  "pickforge-viewer": "brontes-viewer",
  "pickforge-lab": "brontes-lab",
  "pickforge-mcp": "brontes-mcp",
};

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: ["ignore", "pipe", "inherit"], ...options });
  if (result.error !== undefined) {
    fail(`${command} did not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
  return result.stdout?.toString("utf8") ?? "";
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function parseArgs(argv) {
  const options = { strip: false };
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === "--strip") {
      options.strip = true;
      continue;
    }
    const value = argv[index + 1];
    if (!["--out", "--tarball", "--brontes", "--viewer", "--bun"].includes(name) || value === undefined) {
      fail(`unknown or incomplete option: ${name}`);
    }
    options[name.slice(2)] = path.resolve(value);
    index += 1;
  }
  if (options.out === undefined) {
    fail("usage: build-standalone-bundle.mjs --out <dir> [--tarball <file>] [--brontes <file>] [--viewer <file>] [--bun <file>] [--strip]");
  }
  return options;
}

function packCli(work) {
  const dest = path.join(work, "pack");
  fs.mkdirSync(dest);
  const out = run("npm", ["pack", "--json", "--pack-destination", dest], {
    cwd: path.join(REPO, "packages", "cli"),
  });
  const [entry] = JSON.parse(out);
  return path.join(dest, entry.filename);
}

function fetchBun(work) {
  const zip = path.join(work, BUN_ZIP);
  const url = `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${BUN_ZIP}`;
  run("curl", ["-fsSL", "--retry", "3", "-o", zip, url]);
  if (sha256(zip) !== BUN_ZIP_SHA256) {
    fail(`${BUN_ZIP} does not match its pinned SHA-256`);
  }
  run("unzip", ["-q", "-j", zip, "bun-linux-x64-baseline/bun", "-d", work]);
  return path.join(work, "bun");
}

/** The npm package, with only what it needs to run, in `<root>/app`. */
function stageApp(tarball, root, work) {
  const unpacked = path.join(work, "unpacked");
  fs.mkdirSync(unpacked);
  run("tar", ["-xzf", tarball, "-C", unpacked]);
  const app = path.join(root, "app");
  fs.renameSync(path.join(unpacked, "package"), app);
  const manifest = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8"));
  // npm resolves dev dependencies even when it leaves them out, and the
  // workspace ones are not published. The bundle runs no package scripts.
  delete manifest.devDependencies;
  delete manifest.scripts;
  fs.writeFileSync(path.join(app, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"], {
    cwd: app,
    env: { ...process.env, npm_config_update_notifier: "false" },
  });
  return manifest.version;
}

function launcher(entry) {
  return `#!/bin/sh
# Runs Brontes with the Bun runtime of this bundle. No Node.js is needed.
# The flags keep a project's .env and bunfig.toml out of Brontes.
self="$(readlink -f -- "$0")" || exit 1
root="\${self%/bin/*}"
exec "$root/runtime/bun" --no-env-file --no-install --config="$root/runtime/bunfig.toml" "$root/app/dist/${entry}" "$@"
`;
}

function copyBinary(from, to, strip) {
  if (!fs.existsSync(from)) {
    fail(`${from} is missing`);
  }
  fs.copyFileSync(from, to);
  fs.chmodSync(to, 0o755);
  if (strip) {
    run("strip", [to]);
  }
}

function probe(file, args, accepted) {
  const reported = run(file, args, { env: { PATH: "/usr/bin:/bin", HOME: os.tmpdir() } }).trim();
  if (!accepted.includes(reported)) {
    fail(`${path.basename(file)} ${args.join(" ")} reported "${reported}"; expected "${accepted[0]}"`);
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "brontes-bundle-"));
  try {
    const root = path.join(work, "brontes");
    for (const dir of ["bin", "runtime"]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    const version = stageApp(options.tarball ?? packCli(work), root, work);

    copyBinary(options.bun ?? fetchBun(work), path.join(root, "runtime", "bun"), false);
    fs.writeFileSync(
      path.join(root, "runtime", "bunfig.toml"),
      "# Brontes runs with this empty config, not the bunfig.toml of a project.\n",
    );
    probe(path.join(root, "runtime", "bun"), ["--version"], [BUN_VERSION]);

    const bin = path.join(root, "bin");
    copyBinary(options.brontes ?? path.join(REPO, "target", "release", "brontes"), path.join(bin, "brontes"), options.strip);
    copyBinary(
      options.viewer ?? path.join(REPO, "target", "release", "brontes-viewer"),
      path.join(bin, "brontes-viewer"),
      options.strip,
    );
    for (const [name, entry] of Object.entries(LAUNCHERS)) {
      fs.writeFileSync(path.join(bin, name), launcher(entry), { mode: 0o755 });
    }
    for (const [alias, name] of Object.entries(ALIASES)) {
      fs.symlinkSync(name, path.join(bin, alias));
    }
    fs.writeFileSync(
      path.join(root, "brontes-bundle.json"),
      `${JSON.stringify(
        {
          format: 1,
          name: "brontes-bundle",
          version,
          target: TARGET,
          runtime: { name: "bun", version: BUN_VERSION },
          commands: ["brontes", "brontes-viewer", ...Object.keys(LAUNCHERS), ...Object.keys(ALIASES)],
        },
        null,
        2,
      )}\n`,
    );

    // Every command must start from the bundle alone, before it is packed.
    probe(path.join(bin, "brontes"), ["--version"], [`brontes ${version}`, `pickforge ${version}`]);
    probe(path.join(bin, "brontes-viewer"), ["--version"], [`brontes-viewer ${version}`, `pickforge-viewer ${version}`]);
    for (const name of ["brontes-lab", "brontes-mcp", "pickforge-lab", "pickforge-mcp"]) {
      probe(path.join(bin, name), ["--version"], [version]);
    }

    fs.mkdirSync(options.out, { recursive: true });
    const archive = path.join(options.out, ASSET);
    const mtime = process.env.SOURCE_DATE_EPOCH ?? String(Math.floor(Date.now() / 1000));
    run("tar", [
      "--sort=name",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      `--mtime=@${mtime}`,
      "-czf",
      archive,
      "-C",
      work,
      "brontes",
    ]);
    fs.writeFileSync(`${archive}.sha256`, `${sha256(archive)}  ${ASSET}\n`);
    console.log(`${archive} (${version}, ${fs.statSync(archive).size} bytes)`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
