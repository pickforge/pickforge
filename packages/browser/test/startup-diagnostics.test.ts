import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatChromeStartupDiagnostics } from "../src/startup-diagnostics.js";

const MAX_LOG_TAIL_BYTES = 8 * 1024;

let tmp: string;
let endpointFile: string;
let logPath: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-chrome-diagnostics-"));
  endpointFile = path.join(tmp, "cdp-endpoint");
  logPath = path.join(tmp, "daemon-logs", "actual-chrome.log");
  fs.mkdirSync(path.dirname(logPath));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function diagnostics(
  reason: "exited" | "timeout" = "timeout",
  published = false,
): string {
  return formatChromeStartupDiagnostics({
    endpointFile,
    logPath,
    reason,
    published,
  });
}

describe("formatChromeStartupDiagnostics", () => {
  it("includes only a bounded, redacted log tail", () => {
    fs.writeFileSync(
      logPath,
      `discarded-prefix${"x".repeat(9000)}\n` +
        "startup failed GITHUB_TOKEN=secret-value\n",
    );

    const output = diagnostics();

    expect(output).not.toContain("discarded-prefix");
    expect(output).not.toContain("secret-value");
    expect(output).toContain("startup failed GITHUB_TOKEN=[REDACTED]");
    expect(Buffer.byteLength(output)).toBeLessThan(MAX_LOG_TAIL_BYTES + 200);
  });

  it("drops a secret fragment that crosses the tail boundary", () => {
    const secretLine = "GITHUB_TOKEN=ghp_CROSS_BOUNDARY_SECRET_1234567890\n";
    const leakedFragment = "CROSS_BOUNDARY_SECRET_1234567890";
    const cut = secretLine.indexOf(leakedFragment);
    const remainder = secretLine.slice(cut);
    const safeLine = "safe diagnostic after secret\n";
    const padding = "x".repeat(
      MAX_LOG_TAIL_BYTES - Buffer.byteLength(remainder + safeLine),
    );
    fs.writeFileSync(
      logPath,
      `discarded-prefix${secretLine.slice(0, cut)}${remainder}${safeLine}${padding}`,
    );

    const output = diagnostics();

    expect(output).not.toContain(leakedFragment);
    expect(output).toContain("safe diagnostic after secret");
  });
});
