import { describe, expect, it } from "vitest";
import { renderJsonSnippet } from "../src/index.js";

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
