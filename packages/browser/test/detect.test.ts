import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectChromeBinary, requireChromeBinary } from "../src/detect.js";
import { writeExecutable } from "./fakes.js";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-detect-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("detectChromeBinary", () => {
  it("honors an executable PICKFORGE_CHROME_BIN override by absolute path", () => {
    const custom = path.join(tmp, "custom-chrome");
    writeExecutable(custom, "#!/bin/sh\nexit 0\n");
    expect(
      detectChromeBinary({ env: { PATH: "", PICKFORGE_CHROME_BIN: custom } }),
    ).toBe(custom);
  });

  it("prefers the explicit binaryPath option over PATH and env", () => {
    const custom = path.join(tmp, "opt-chrome");
    writeExecutable(custom, "#!/bin/sh\nexit 0\n");
    const binDir = path.join(tmp, "bin");
    writeExecutable(path.join(binDir, "chromium"), "#!/bin/sh\nexit 0\n");
    expect(
      detectChromeBinary({ env: { PATH: binDir }, binaryPath: custom }),
    ).toBe(custom);
  });
});

describe("requireChromeBinary", () => {
  it("throws a specific error when a configured override is unusable", () => {
    expect(() =>
      requireChromeBinary({
        env: { PATH: "", PICKFORGE_CHROME_BIN: path.join(tmp, "ghost") },
      }),
    ).toThrow(/Configured Chrome binary is not usable/);
  });
});
