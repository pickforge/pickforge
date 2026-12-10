#!/usr/bin/env node
// Writes <dir>/update.json: the version of a release, and the size and SHA-256
// of each Rust binary in <dir>. The release workflow signs this file, and
// `pickforge-lab update` trusts nothing else.
//
//   node scripts/update-manifest.mjs <dir> <version>
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// `pickforge-lab update` asks for these by name; see packages/cli/src/update/install.ts.
const BINARIES = [
  "pickforge-linux-x86_64",
  "pickforge-macos-arm64",
  "pickforge-viewer-linux-x86_64",
];

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

const [dir, version] = process.argv.slice(2);
if (dir === undefined || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? "")) {
  fail("usage: update-manifest.mjs <dir> <version>");
}

const assets = {};
for (const name of BINARIES) {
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
fs.writeFileSync(
  path.join(dir, "update.json"),
  `${JSON.stringify({ version, assets }, null, 2)}\n`,
);
