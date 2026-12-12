import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tryFastDispatch } from "../src/fast-dispatch.js";
import { buildProgram } from "../src/program.js";

describe("tryFastDispatch", () => {
  it("prints the package version for --version and -V without loading Commander", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await tryFastDispatch(["--version"])).toBe(0);
      expect(await tryFastDispatch(["-V"])).toBe(0);
      expect(log).toHaveBeenCalledTimes(2);
      expect(String(log.mock.calls[0]?.[0])).toMatch(/^\d+\.\d+\.\d+/);
    } finally {
      log.mockRestore();
    }
  });

  it("falls through to Commander for help, unknown flags, and incomplete internal invocations", async () => {
    expect(await tryFastDispatch(["--help"])).toBeUndefined();
    expect(await tryFastDispatch(["session", "status"])).toBeUndefined();
    expect(await tryFastDispatch(["internal", "viewer-bridge"])).toBeUndefined();
    expect(await tryFastDispatch(["internal", "viewer-bridge", "--help"])).toBeUndefined();
    expect(await tryFastDispatch(["internal", "viewer-bridge", "--session", "desk-1", "--extra"])).toBeUndefined();
    expect(await tryFastDispatch(["internal", "viewer-host", "--session", "desk-1"])).toBeUndefined();
    expect(await tryFastDispatch(["internal", "takeover-watchdog", "--session", "desk-1"])).toBeUndefined();
    expect(await tryFastDispatch(["internal", "unknown"])).toBeUndefined();
  });

  it("does not forward Commander's trailing Command object into optional env parameters", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lazy-env-"));
    const codexHome = path.join(tmp, "codex");
    fs.mkdirSync(codexHome, { recursive: true });
    const configPath = path.join(codexHome, "config.toml");
    const prevCodex = process.env.CODEX_HOME;
    const prevPickforge = process.env.PICKFORGE_HOME;
    const prevExitCode = process.exitCode;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      process.env.CODEX_HOME = codexHome;
      process.env.PICKFORGE_HOME = path.join(tmp, "pickforge");
      process.exitCode = undefined;
      await buildProgram().parseAsync(["node", "pickforge-lab", "agents", "link", "codex", "--json"]);
      expect(process.exitCode).toBe(0);
      expect(fs.readFileSync(configPath, "utf8")).toContain("pickforge-lab");
      await buildProgram().parseAsync(["node", "pickforge-lab", "agents", "unlink", "codex", "--json"]);
      expect(process.exitCode).toBe(0);
      expect(fs.readFileSync(configPath, "utf8")).not.toContain("pickforge-lab");
    } finally {
      log.mockRestore();
      process.exitCode = prevExitCode;
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
      if (prevPickforge === undefined) delete process.env.PICKFORGE_HOME;
      else process.env.PICKFORGE_HOME = prevPickforge;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
