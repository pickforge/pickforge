import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  linkCodex,
  linkCursor,
  recordAgentState,
  removeMcpServerFromJsonFile,
  runAgentsDoctor,
  type AgentsDoctorCheck,
} from "../src/index.js";

let tmpDir: string;
let home: string;
let env: Record<string, string>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-doctor-"));
  home = path.join(tmpDir, "home");
  fs.mkdirSync(home, { recursive: true });
  env = {
    HOME: home,
    PICKFORGE_HOME: path.join(home, "state"),
    PATH: path.join(tmpDir, "bin"),
  };
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function check(
  checks: AgentsDoctorCheck[],
  id: string,
): AgentsDoctorCheck {
  const found = checks.find((candidate) => candidate.id === id);
  expect(found, `check ${id}`).toBeDefined();
  return found as AgentsDoctorCheck;
}

describe("runAgentsDoctor", () => {
  it("reports ok for healthy registrations and pickforge-lab on PATH", async () => {
    const bin = path.join(tmpDir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "pickforge-lab"), "#!/bin/sh\n");
    fs.chmodSync(path.join(bin, "pickforge-lab"), 0o755);
    await linkCodex(path.join(home, ".codex", "config.toml"));
    await linkCursor(path.join(home, ".cursor", "mcp.json"));

    const report = await runAgentsDoctor({ env });
    expect(report.ok).toBe(true);
    expect(check(report.checks, "agent-codex").detail).toContain("registered");
    expect(check(report.checks, "agent-cursor").detail).toContain(
      "registered",
    );
    expect(check(report.checks, "pickforge-lab-bin").status).toBe("ok");
  });

  it("flags owned legacy JSON entries as stale and says to re-link", async () => {
    const configPaths = {
      "claude-code": path.join(home, ".claude.json"),
      cursor: path.join(home, ".cursor", "mcp.json"),
      pi: path.join(home, ".config", "mcp", "mcp.json"),
    } as const;
    for (const configPath of Object.values(configPaths)) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          mcpServers: {
            picklab: { command: "picklab", args: ["mcp", "serve"] },
          },
        }),
      );
    }

    const report = await runAgentsDoctor({ env });

    expect(report.ok).toBe(false);
    for (const name of Object.keys(configPaths)) {
      const agentCheck = check(report.checks, `agent-${name}`);
      expect(agentCheck.status).toBe("problem");
      expect(agentCheck.detail).toContain("owned legacy picklab entry");
      expect(agentCheck.detail).toContain(`agents link ${name}`);
    }
  });

  it("flags configs recorded as linked that lost the pickforge-lab entry", async () => {
    const configPath = path.join(home, ".cursor", "mcp.json");
    await linkCursor(configPath);
    await recordAgentState("cursor", { registered: true, configPath }, env);
    await removeMcpServerFromJsonFile(configPath);

    const report = await runAgentsDoctor({ env });
    expect(report.ok).toBe(false);
    const cursorCheck = check(report.checks, "agent-cursor");
    expect(cursorCheck.status).toBe("problem");
    expect(cursorCheck.detail).toContain("stale");
  });

  it("ignores state entries recorded for a different config path", async () => {
    const defaultPath = path.join(home, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(defaultPath), { recursive: true });
    fs.writeFileSync(
      defaultPath,
      JSON.stringify({ mcpServers: { other: { command: "x", args: [] } } }),
    );
    const customPath = path.join(tmpDir, "custom.json");
    await linkCursor(customPath);
    await recordAgentState(
      "cursor",
      { registered: true, configPath: customPath },
      env,
    );

    const report = await runAgentsDoctor({ env });
    expect(report.ok).toBe(true);
    const cursorCheck = check(report.checks, "agent-cursor");
    expect(cursorCheck.status).toBe("ok");
  });

  it("flags configs recorded as linked when the file is missing entirely", async () => {
    const configPath = path.join(home, ".cursor", "mcp.json");
    await linkCursor(configPath);
    await recordAgentState("cursor", { registered: true, configPath }, env);
    fs.rmSync(configPath);

    const report = await runAgentsDoctor({ env });
    expect(report.ok).toBe(false);
    const cursorCheck = check(report.checks, "agent-cursor");
    expect(cursorCheck.status).toBe("problem");
    expect(cursorCheck.detail).toContain("no longer exists");
  });

  it("warns when a JSON config exists but is not strict JSON", async () => {
    const configPath = path.join(home, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, '{\n  // jsonc comment\n  "mcpServers": {},\n}\n');

    const report = await runAgentsDoctor({ env });
    expect(report.ok).toBe(true);
    const cursorCheck = check(report.checks, "agent-cursor");
    expect(cursorCheck.status).toBe("warn");
    expect(cursorCheck.detail).toContain("not parseable as strict JSON");
  });
});
