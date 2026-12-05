import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureCliBuilt } from "./build-once.js";
import { cliSpawnTimeout } from "./spawn-timeout.js";

const cliPath = fileURLToPath(new URL("../dist/pickforge-lab.js", import.meta.url));

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(
  args: string[],
  env: Record<string, string>,
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseJson(result: CliResult): Record<string, any> {
  try {
    return JSON.parse(result.stdout) as Record<string, any>;
  } catch (error) {
    throw new Error(
      `CLI did not print JSON (${(error as Error).message}); ` +
        `stdout: ${result.stdout}; stderr: ${result.stderr}`,
    );
  }
}

let tmpDir: string;
let home: string;
let env: Record<string, string>;

beforeAll(async () => {
  await ensureCliBuilt();
}, 300_000);

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-agents-cli-"));
  home = path.join(tmpDir, "home");
  fs.mkdirSync(home, { recursive: true });
  env = {
    HOME: home,
    PICKFORGE_HOME: path.join(home, "state"),
    PATH: path.join(tmpDir, "empty-bin"),
  };
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function backupsIn(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((entry) => entry.includes("pickforge-backup"));
}

describe("pickforge-lab agents list", () => {
  it("lists the builtin agents as not registered in a clean home", async () => {
    const result = await runCli(["agents", "list", "--json"], env);
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.ok).toBe(true);
    const byName = Object.fromEntries(
      report.agents.map((agent: any) => [agent.name, agent]),
    );
    expect(Object.keys(byName).sort()).toEqual([
      "claude-code",
      "codex",
      "cursor",
      "pi",
    ]);
    expect(byName.codex.configPath).toBe(
      path.join(home, ".codex", "config.toml"),
    );
    expect(byName["claude-code"].configPath).toBe(
      path.join(home, ".claude.json"),
    );
    expect(byName.cursor.configPath).toBe(
      path.join(home, ".cursor", "mcp.json"),
    );
    expect(byName.pi.configPath).toBe(
      path.join(home, ".config", "mcp", "mcp.json"),
    );
    for (const agent of report.agents) {
      expect(agent.registered).toBe(false);
      expect(agent.configExists).toBe(false);
    }
  });

  it("honors repeatable --config-path overrides", async () => {
    const configPath = path.join(tmpDir, "elsewhere.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          "pickforge-lab": { command: "pickforge-lab", args: ["mcp", "serve"] },
          "pickforge-lab-browser": {
            command: "pickforge-lab",
            args: ["browser", "devtools-mcp"],
          },
        },
      }),
    );
    const result = await runCli(
      ["agents", "list", "--config-path", `cursor=${configPath}`, "--json"],
      env,
    );
    expect(result.code).toBe(0);
    const cursor = parseJson(result).agents.find(
      (agent: any) => agent.name === "cursor",
    );
    expect(cursor.configPath).toBe(configPath);
    expect(cursor.registered).toBe(true);
  });
});

describe("pickforge-lab agents link cursor", () => {
  it("merges into an existing config with a backup and stays idempotent", async () => {
    const configPath = path.join(tmpDir, "cursor-mcp.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({ mcpServers: { other: { command: "other", args: [] } } }),
    );

    const linked = await runCli(
      ["agents", "link", "cursor", "--config-path", configPath, "--json"],
      env,
    );
    expect(linked.code).toBe(0);
    const report = parseJson(linked);
    expect(report.ok).toBe(true);
    expect(report.registered).toBe(true);
    expect(report.changed).toBe(true);
    expect(report.backupPath).toContain("pickforge-backup");
    expect(fs.existsSync(report.backupPath)).toBe(true);

    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(config.mcpServers["pickforge-lab"]).toEqual({
      command: "pickforge-lab",
      args: ["mcp", "serve"],
    });
    expect(config.mcpServers.other).toEqual({ command: "other", args: [] });

    expect(
      fs.existsSync(
        path.join(env.PICKFORGE_HOME, "agents", "pickforge-mcp.json"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(env.PICKFORGE_HOME, "agents", "pickforge-mcp.toml"),
      ),
    ).toBe(true);

    const again = await runCli(
      ["agents", "install", "cursor", "--config-path", configPath, "--json"],
      env,
    );
    expect(again.code).toBe(0);
    const secondReport = parseJson(again);
    expect(secondReport.changed).toBe(false);
    expect(backupsIn(tmpDir)).toHaveLength(1);
  }, cliSpawnTimeout(2));
});

describe("pickforge-lab agents link codex", () => {
  it("appends a marker block and removes it on unlink", async () => {
    const configPath = path.join(tmpDir, "codex-config.toml");
    fs.writeFileSync(configPath, 'model = "gpt-5"\n');

    const linked = await runCli(
      ["agents", "link", "codex", "--config-path", configPath, "--json"],
      env,
    );
    expect(linked.code).toBe(0);
    expect(parseJson(linked).registered).toBe(true);
    const content = fs.readFileSync(configPath, "utf8");
    expect(content).toContain('model = "gpt-5"');
    expect(content).toContain("# >>> pickforge-lab >>>");
    expect(content).toContain('[mcp_servers."pickforge-lab"]');
    expect(content).not.toContain("pickforge-lab-browser");
    expect(content).toContain("# <<< pickforge-lab <<<");

    const unlinked = await runCli(
      ["agents", "unlink", "codex", "--config-path", configPath, "--json"],
      env,
    );
    expect(unlinked.code).toBe(0);
    const after = fs.readFileSync(configPath, "utf8");
    expect(after).toContain('model = "gpt-5"');
    expect(after).not.toContain("pickforge-lab");
  }, cliSpawnTimeout(2));
});

describe("pickforge-lab agents link claude-code (claude binary on PATH)", () => {
  function installFakeClaude(
    script = '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "${CLAUDE_ARGS_FILE}"\n',
  ): { binDir: string; argsFile: string } {
    const binDir = path.join(tmpDir, "fake-bin");
    fs.mkdirSync(binDir, { recursive: true });
    const claude = path.join(binDir, "claude");
    fs.writeFileSync(claude, script);
    fs.chmodSync(claude, 0o755);
    return { binDir, argsFile: path.join(tmpDir, "claude-args.txt") };
  }

  function recordedArgs(argsFile: string): string[] {
    return fs
      .readFileSync(argsFile, "utf8")
      .split("\n")
      .filter((line) => line !== "");
  }

  it("adds the browser relay through claude mcp add with --browser", async () => {
    const { binDir, argsFile } = installFakeClaude();
    const result = await runCli(
      ["agents", "install", "claude-code", "--browser", "--json"],
      { ...env, PATH: binDir, CLAUDE_ARGS_FILE: argsFile },
    );
    expect(result.code).toBe(0);
    expect(parseJson(result).browser).toBe(true);
    expect(recordedArgs(argsFile)).toEqual([
      "mcp",
      "add",
      "--scope",
      "user",
      "pickforge-lab",
      "--",
      "pickforge-lab",
      "mcp",
      "serve",
      "mcp",
      "add",
      "--scope",
      "user",
      "pickforge-lab-browser",
      "--",
      "pickforge-lab",
      "browser",
      "devtools-mcp",
    ]);
  });
});

describe("pickforge-lab agents add / unlink (custom)", () => {
  it("adds a custom agent, lists it, and removes it", async () => {
    const added = await runCli(
      [
        "agents",
        "add",
        "--name",
        "my-agent",
        "--mcp-command",
        "pickforge-lab mcp serve",
        "--json",
      ],
      env,
    );
    expect(added.code).toBe(0);
    const addReport = parseJson(added);
    expect(addReport.ok).toBe(true);
    expect(addReport.configPath).toBe(
      path.join(env.PICKFORGE_HOME, "agents", "my-agent.json"),
    );
    expect(addReport.command).toBe("pickforge-lab");
    expect(addReport.args).toEqual(["mcp", "serve"]);

    const listed = parseJson(await runCli(["agents", "list", "--json"], env));
    const custom = listed.agents.find(
      (agent: any) => agent.name === "my-agent",
    );
    expect(custom).toBeDefined();
    expect(custom.kind).toBe("custom");
    expect(custom.registered).toBe(true);

    const removed = await runCli(
      ["agents", "unlink", "my-agent", "--json"],
      env,
    );
    expect(removed.code).toBe(0);
    expect(parseJson(removed).changed).toBe(true);
    const after = parseJson(await runCli(["agents", "list", "--json"], env));
    expect(
      after.agents.find((agent: any) => agent.name === "my-agent"),
    ).toBeUndefined();
  }, cliSpawnTimeout(4));

  it("fails for unknown agents", async () => {
    const result = await runCli(["agents", "link", "nope", "--json"], env);
    expect(result.code).toBe(1);
    expect(parseJson(result).errors.join("\n")).toContain('Unknown agent "nope"');
  });
});

describe("pickforge-lab agents doctor", () => {
  it("exits 0 with no problem entries after link then unlink", async () => {
    expect((await runCli(["agents", "link", "cursor", "--json"], env)).code).toBe(0);
    expect(
      (await runCli(["agents", "unlink", "cursor", "--json"], env)).code,
    ).toBe(0);
    expect(
      backupsIn(path.join(home, ".cursor")).length,
    ).toBeGreaterThanOrEqual(1);

    const result = await runCli(["agents", "doctor", "--json"], env);
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.ok).toBe(true);
    expect(
      report.checks.filter((check: any) => check.status === "problem"),
    ).toEqual([]);
  }, cliSpawnTimeout(3));

  it("inspects nonstandard config paths via --config-path", async () => {
    const configPath = path.join(tmpDir, "custom-codex.toml");
    fs.writeFileSync(configPath, "# >>> pickforge-lab >>>\n# <<< pickforge-lab <<<\n");

    const clean = await runCli(["agents", "doctor", "--json"], env);
    expect(clean.code).toBe(0);

    const overridden = await runCli(
      ["agents", "doctor", "--config-path", `codex=${configPath}`, "--json"],
      env,
    );
    expect(overridden.code).toBe(1);
    expect(parseJson(overridden).errors.join("\n")).toContain("stale");
  }, cliSpawnTimeout(2));
});
