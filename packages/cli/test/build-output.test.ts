import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";
import { ensureCliBuilt } from "./build-once.js";

const dist = new URL("../dist/", import.meta.url);
// Copied from sibling packages as is, not bundled by tsup.
const SUPERVISOR = "supervisor-main.js";
const VNC_GATE = "vnc-gate-main.js";

beforeAll(ensureCliBuilt, 300_000);

it("emits ESM bundles and linked sourcemaps for every CLI chunk", () => {
  const files = readdirSync(dist).filter((file) => file.endsWith(".js") && file !== SUPERVISOR && file !== VNC_GATE);
  expect(files).toEqual(expect.arrayContaining(["pickforge-lab.js", "pickforge-mcp.js"]));
  for (const file of files) {
    const code = readFileSync(new URL(file, dist), "utf8");
    expect(code).toContain(`//# sourceMappingURL=${file}.map`);
    expect(code).not.toMatch(/(?:from\s*|import\s*\()["']@pickforge\//);
    const map = JSON.parse(readFileSync(new URL(`${file}.map`, dist), "utf8"));
    expect(map.version).toBe(3);
    // esbuild's generated runtime helpers have no original source to map.
    if (map.sources.length > 0) expect(map.mappings.length).toBeGreaterThan(0);
    expect(map.sourcesContent).toHaveLength(map.sources.length);
  }
});

it("ships the browser supervisor script unchanged next to the entrypoints", () => {
  const source = new URL("../../browser/src/supervisor-main.js", import.meta.url);
  expect(readFileSync(new URL(SUPERVISOR, dist), "utf8")).toBe(readFileSync(source, "utf8"));
});

it("ships the writable VNC gate script unchanged next to the entrypoints", () => {
  const source = new URL("../../desktop-linux/src/vnc-gate-main.js", import.meta.url);
  expect(readFileSync(new URL(VNC_GATE, dist), "utf8")).toBe(readFileSync(source, "utf8"));
});
