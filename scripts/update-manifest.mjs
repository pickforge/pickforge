#!/usr/bin/env node
// Writes <dir>/update.json: the version of a release, and the size and SHA-256
// of each Rust binary and of the standalone bundle in <dir>. The release
// workflow signs this file, and `pickforge-lab update` and install.sh trust
// nothing else.
//
//   node scripts/update-manifest.mjs <dir> <version> [--require-bundle]
//
// The bundle goes in when it is there. Releases and candidates pass
// --require-bundle, so a missing bundle stops them.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// `pickforge-lab update` asks for these by name; see packages/cli/src/update/install.ts.
// Each `brontes*` asset has a legacy `pickforge*` twin with the same bytes, which
// older updaters ask for.
const BINARIES = [
  "brontes-linux-x86_64",
  "brontes-macos-arm64",
  "brontes-viewer-linux-x86_64",
  "pickforge-linux-x86_64",
  "pickforge-macos-arm64",
  "pickforge-viewer-linux-x86_64",
];
// The standalone Linux bundle, which install.sh and bundle installs download.
const BUNDLE = "brontes-bundle-linux-x86_64.tar.gz";

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

const [dir, version, ...flags] = process.argv.slice(2);
if (
  dir === undefined ||
  !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? "") ||
  flags.some((flag) => flag !== "--require-bundle")
) {
  fail("usage: update-manifest.mjs <dir> <version> [--require-bundle]");
}
const files = [...BINARIES];
if (flags.includes("--require-bundle") || fs.existsSync(path.join(dir, BUNDLE))) {
  files.push(BUNDLE);
}

const assets = {};
for (const name of files) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) {
    fail(`${file} is missing`);
  }
  const data = fs.readFileSync(file);
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  // The checksum file is what the smokes and the installer verified.
  const published = fs.readFileSync(`${file}.sha256`, "utf8").split(/\s/)[0];
  if (published !== sha256) {
    fail(`${file} does not match ${name}.sha256`);
  }
  assets[name] = { size: data.length, sha256 };
}
for (const name of BINARIES.filter((binary) => binary.startsWith("pickforge"))) {
  const twin = name.replace(/^pickforge/, "brontes");
  if (assets[name].sha256 !== assets[twin].sha256) {
    fail(`${name} and ${twin} are not the same bytes`);
  }
}
fs.writeFileSync(
  path.join(dir, "update.json"),
  `${JSON.stringify({ version, assets }, null, 2)}\n`,
);
