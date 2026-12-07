import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runDesktopScroll,
} from "../src/commands/desktop.js";

let tmpDir: string;
let savedPickforgeHome: string | undefined;
let logs: string[];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-desktop-input-"));
  savedPickforgeHome = process.env.PICKFORGE_HOME;
  process.env.PICKFORGE_HOME = path.join(tmpDir, "home");
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    logs.push(line);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedPickforgeHome === undefined) {
    delete process.env.PICKFORGE_HOME;
  } else {
    process.env.PICKFORGE_HOME = savedPickforgeHome;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exitCode = 0;
});

function lastReport(): Record<string, any> {
  return JSON.parse(logs[logs.length - 1]) as Record<string, any>;
}

const opts = { json: true } as const;

describe("runDesktopScroll validation", () => {
  it("rejects non-integer and oversized deltas", async () => {
    expect(await runDesktopScroll("0.5", "1", opts)).toBe(1);
    expect(lastReport().errors[0]).toContain('Invalid deltaX "0.5"');
    expect(await runDesktopScroll("1", "101", opts)).toBe(1);
    expect(lastReport().errors[0]).toContain("at most 100 wheel steps");
    expect(await runDesktopScroll("-101", "1", opts)).toBe(1);
    expect(lastReport().errors[0]).toContain("at most 100 wheel steps");
  });
});
