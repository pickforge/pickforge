import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRun } from "@pickforge/lab-core";
import { buildProgram } from "../src/program.js";

let project: string;
beforeEach(async () => {
  project = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cli-outcome-"));
  vi.stubEnv("PICKFORGE_STORAGE_MODE", "project-local");
});
afterEach(async () => {
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.promises.rm(project, { recursive: true, force: true });
});

it.each([
  ["step", 33, "--step"],
])("rejects more than the allowed number of --%s options", async (_flag, count, option) => {
  const run = await createRun(project, "acceptance", { evidence: true });
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const repeated = Array.from({ length: count }, () => [option, "screenshots/a.png"]).flat();
  await buildProgram().parseAsync(["node", "pickforge-lab", "artifacts", "outcome", run.runId,
    "--scenario", "Checkout", "--status", "blocked", ...repeated, "--json", "--project-dir", project]);
  expect(process.exitCode).toBe(1);
  expect(JSON.parse(output.mock.calls.at(-1)![0]).errors.join(" ")).toMatch(new RegExp(`At most \\d+ ${option} options are allowed`));
});
