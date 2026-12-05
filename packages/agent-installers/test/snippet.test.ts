import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEVICE_PASS_WORKFLOW } from "@pickforge/lab-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  renderJsonSnippet,
  renderTomlSnippet,
  writeSharedSnippets,
} from "../src/index.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-snippet-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("renderJsonSnippet", () => {
  it("renders the exact JSON snippet without the browser relay by default", () => {
    expect(renderJsonSnippet()).toBe(
      `${JSON.stringify(
        {
          mcpServers: {
            "pickforge-lab": { command: "pickforge-lab", args: ["mcp", "serve"] },
          },
        },
        null,
        2,
      )}\n`,
    );
  });
});

describe("writeSharedSnippets", () => {
  it("writes shared snippets and the acceptance workflow into the agents dir", async () => {
    const env = { PICKFORGE_HOME: path.join(tmpDir, "state") };
    const snippets = await writeSharedSnippets(env);
    expect(snippets.devicePassPath).toBe(
      path.join(tmpDir, "state", "agents", "device-pass.md"),
    );
    const workflow = fs.readFileSync(snippets.devicePassPath, "utf8");
    expect(workflow).toBe(DEVICE_PASS_WORKFLOW);
    expect(snippets.jsonPath).toBe(
      path.join(tmpDir, "state", "agents", "pickforge-mcp.json"),
    );
    expect(snippets.tomlPath).toBe(
      path.join(tmpDir, "state", "agents", "pickforge-mcp.toml"),
    );
    expect(fs.readFileSync(snippets.jsonPath, "utf8")).toBe(
      renderJsonSnippet(),
    );
    expect(fs.readFileSync(snippets.tomlPath, "utf8")).toBe(
      renderTomlSnippet(),
    );
  });
});
