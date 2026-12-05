import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findOnPath } from "@pickforge/lab-desktop-linux";
import {
  fakePath,
  writeExecutable,
  writeFakeChrome,
} from "../../browser/test/fakes.js";
import { ensureCliBuilt } from "./build-once.js";
import { cliSpawnTimeout } from "./spawn-timeout.js";

const cliPath = fileURLToPath(new URL("../dist/pickforge-lab.js", import.meta.url));
const hasXvfb = findOnPath("Xvfb") !== null;
const PLANTED_SECRET = "pickforge-lab-cli-browser-secret";

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

let root: string;
let projectDir: string;
let env: Record<string, string>;

beforeAll(async () => {
  await ensureCliBuilt();
}, 300_000);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-cli-browser-"));
  projectDir = path.join(root, "project");
  const home = path.join(root, "home");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  writeFakeChrome(binDir, "ready");
  env = {
    HOME: home,
    PICKFORGE_HOME: home,
    PATH: fakePath(binDir),
    SECRET_TOKEN: PLANTED_SECRET,
  };
});

afterEach(() => {
  runCli(["session", "destroy", "--all", "--json"]);
  fs.rmSync(root, { recursive: true, force: true });
});

function runCli(args: string[]): CliResult {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: projectDir,
    env,
    shell: false,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function parseJson(result: CliResult): Record<string, any> {
  try {
    return JSON.parse(result.stdout) as Record<string, any>;
  } catch (error) {
    throw new Error(
      `CLI did not print JSON (${(error as Error).message}); ` +
        `code: ${result.code}; stdout: ${result.stdout}; stderr: ${result.stderr}`,
    );
  }
}

describe.skipIf(!hasXvfb)("built CLI browser lifecycle", () => {
  it("creates, lists, refuses held deletion, and deletes a named profile with explicit consent", async () => {
    const create = () => runCli(["session", "create", "--type", "browser", "--profile", "ops", "--json"]);
    const first = parseJson(create()).sessions[0];
    expect(first.profileDir).toBe(path.join(env.PICKFORGE_HOME, "profiles", "ops"));
    expect(parseJson(runCli(["profile", "list", "--json"])).profiles[0]).toMatchObject({
      name: "ops", holdingSession: first.id, sizeBytes: expect.any(Number), lastUsedAt: expect.any(String),
    });
    expect(runCli(["profile", "list"]).stdout).toContain(first.id);
    const second = create();
    expect(second.code).toBe(1);
    expect(parseJson(second).errors.join()).toContain(first.id);
    const heldDelete = runCli(["profile", "delete", "ops", "--yes", "--json"]);
    expect(heldDelete.code).toBe(1);
    expect(parseJson(heldDelete).errors.join()).toContain(first.id);
    expect(runCli(["session", "destroy", first.id, "--json"]).code).toBe(0);
    expect(fs.existsSync(first.profileDir)).toBe(true);
    expect(parseJson(runCli(["profile", "list", "--json"])).profiles[0].holdingSession).toBeNull();
    const noConsent = runCli(["profile", "delete", "ops", "--json"]);
    expect(noConsent.code).toBe(1);
    expect(parseJson(noConsent).errors.join()).toContain("--yes");
    expect(fs.existsSync(first.profileDir)).toBe(true);
    const deleted = runCli(["profile", "delete", "ops", "--yes", "--json"]);
    expect(deleted.code).toBe(0);
    expect(parseJson(deleted).deleted).toBe("ops");
    expect(fs.existsSync(first.profileDir)).toBe(false);
  }, cliSpawnTimeout(9));

  it(
    "creates, reports, lists, and destroys a browser session from the bundled CLI",
    async () => {
      const createdResult = await runCli([
        "session",
        "create",
        "--type",
        "browser",
        "--width",
        "960",
        "--height",
        "640",
        "--json",
      ]);
      expect(createdResult.code).toBe(0);
      const created = parseJson(createdResult);
      expect(created.ok).toBe(true);
      expect(created.sessions).toHaveLength(1);
      const session = created.sessions[0] as Record<string, any>;
      expect(session.id).toMatch(/^brow-[0-9a-f]+$/);
      expect(session.type).toBe("browser");
      expect(session.display).toMatch(/^:\d+$/);
      expect(session).not.toHaveProperty("cdpPort");
      expect(createdResult.stdout).not.toContain("/devtools/browser/");

      const chromeEnv = JSON.parse(
        fs.readFileSync(
          path.join(session.profileDir as string, "fake-chrome-env.json"),
          "utf8",
        ),
      ) as Record<string, string>;
      expect(chromeEnv.SECRET_TOKEN).toBeUndefined();

      const statusResult = await runCli([
        "session",
        "status",
        session.id as string,
        "--json",
      ]);
      expect(statusResult.code).toBe(0);
      const status = parseJson(statusResult).sessions[0] as Record<string, any>;
      expect(status.status).toBe("running");
      expect(status.desktop.xvfbAlive).toBe(true);
      expect(status.desktop.displayAlive).toBe(true);
      expect(status.browser.browserAlive).toBe(true);
      expect(status.browser).not.toHaveProperty("cdpPort");
      expect(status.viewer).toEqual({
        endpoint: null,
        ready: false,
        readOnly: false,
      });

      const textStatus = await runCli([
        "session",
        "status",
        session.id as string,
      ]);
      expect(textStatus.code).toBe(0);
      expect(textStatus.stdout).toContain("browser=alive");
      expect(textStatus.stdout).not.toContain("cdp");

      const all = parseJson(
        await runCli(["session", "status", "--json"]),
      ).sessions as Array<Record<string, any>>;
      expect(all.map((entry) => entry.id)).toContain(session.id);

      const profileDir = session.profileDir as string;
      const destroyed = await runCli([
        "session",
        "destroy",
        "--all",
        "--json",
      ]);
      expect(destroyed.code).toBe(0);
      expect(parseJson(destroyed).destroyed).toEqual([session.id]);
      expect(fs.existsSync(profileDir)).toBe(false);
    },
    60_000,
  );

  it(
    "creates a browser session with an asynchronous read-only viewer",
    async () => {
      const binDir = path.join(root, "bin");
      writeExecutable(
        path.join(binDir, "x11vnc"),
        `#!${process.execPath}\n` +
          'const net = require("node:net");\n' +
          "const args = process.argv.slice(2);\n" +
          'const port = Number(args[args.indexOf("-rfbport") + 1]);\n' +
          "const server = net.createServer((socket) => socket.end());\n" +
          'server.listen(port, "127.0.0.1");\n' +
          'process.on("SIGTERM", () => server.close(() => process.exit(0)));\n',
      );
      // This test covers noVNC even when CI installs the real native viewer.
      writeExecutable(path.join(binDir, "pickforge-viewer"), "#!/bin/sh\nexit 1\n");
      // The viewer prefers "chromium"; this fake shadows any real one.
      writeExecutable(
        path.join(binDir, "chromium"),
        `#!${process.execPath}\nprocess.stdout.write("ignored viewer output\\n");\n`,
      );
      env.DISPLAY = ":0";

      const createdResult = await runCli([
        "session",
        "create",
        "--type",
        "browser",
        "--viewer",
        "--json",
      ]);
      expect(createdResult.code).toBe(0);
      const created = parseJson(createdResult);
      const session = created.sessions[0] as Record<string, any>;
      expect(session.type).toBe("browser");
      expect(created.viewer).toMatchObject({
        sessionId: session.id,
        opened: true,
        browser: "chromium",
      });
      expect(createdResult.stdout).not.toContain("#token=");

      const status = parseJson(
        await runCli(["session", "status", session.id as string, "--json"]),
      ).sessions[0] as Record<string, any>;
      expect(status.browser.browserAlive).toBe(true);
      expect(status.desktop.vncAlive).toBe(true);
      expect(status.viewer).toMatchObject({
        ready: true,
        readOnly: true,
      });
    },
    60_000,
  );

  it(
    "relays the exact upstream DevTools MCP tool catalog over the built CLI",
    async () => {
      const created = parseJson(
        await runCli([
          "session",
          "create",
          "--type",
          "browser",
          "--json",
        ]),
      );
      expect(created.ok).toBe(true);

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cliPath, "browser", "devtools-mcp"],
        cwd: projectDir,
        env,
        stderr: "pipe",
      });
      const client = new Client({
        name: "pickforge-lab-devtools-relay-smoke",
        version: "0.0.0",
      });
      await client.connect(transport);
      try {
        const tools = await client.listTools();
        const names = tools.tools.map((tool) => tool.name);
        expect(names).toEqual(
          expect.arrayContaining([
            "navigate_page",
            "take_snapshot",
            "list_console_messages",
            "list_network_requests",
          ]),
        );
      } finally {
        await client.close();
      }
    },
    60_000,
  );
});
