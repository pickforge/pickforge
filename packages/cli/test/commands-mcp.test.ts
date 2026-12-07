import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { cliPath, makeEnv, version } from "./commands-harness.js";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number;
  result?: Record<string, any>;
  error?: Record<string, any>;
}

interface McpDialogue {
  responses: Map<number, JsonRpcResponse>;
  exitCode: number | null;
}

function speakMcp(
  argv: string[],
  env: Record<string, string>,
): Promise<McpDialogue> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const responses = new Map<number, JsonRpcResponse>();
    let buffer = "";
    let settled = false;
    let stdinEnded = false;
    const timer = setTimeout(() => {
      settled = true;
      child.kill("SIGKILL");
      reject(new Error("timed out waiting for MCP responses"));
    }, 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== "") {
          let message: JsonRpcResponse | undefined;
          try {
            message = JSON.parse(line) as JsonRpcResponse;
          } catch {
            message = undefined;
          }
          if (message !== undefined && typeof message.id === "number") {
            responses.set(message.id, message);
          }
        }
        if (responses.has(2) && !stdinEnded) {
          stdinEnded = true;
          child.stdin.end();
        }
        newline = buffer.indexOf("\n");
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ responses, exitCode: code });
      }
    });
    const send = (message: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "pickforge-lab-test", version: "0.0.0" },
      },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  });
}

describe("pickforge-lab mcp serve", () => {
  it("serves MCP over stdio and exits 0 when the client closes stdin", async () => {
    const env = makeEnv();
    const { responses, exitCode } = await speakMcp(
      [cliPath, "mcp", "serve"],
      env,
    );

    expect(exitCode).toBe(0);
    const init = responses.get(1);
    expect(init?.result?.serverInfo).toMatchObject({
      name: "pickforge-lab",
      version,
    });
    const tools = responses.get(2)?.result?.tools as Array<{ name: string }>;
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("session_create");
    expect(names).toContain("desktop_screenshot");
    expect(names).toContain("android_run_adb");
    expect(names).toContain("artifact_report");
  }, 60_000);
});
