import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createRun, recordEvidenceOutcome, writeEvidenceReport } from "@pickforge/lab-core";
import { cliSpawnTimeout } from "./spawn-timeout.js";
import {
  PLANTED_TOKEN,
  PNG_MAGIC,
  makeEnv,
  makeProjectDir,
  parseJson,
  runCli,
  writeSyntheticRun,
} from "./commands-harness.js";

describe("pickforge-lab artifacts", () => {

  it("discovers report paths and latest acceptance without generating reports", async () => {
    const env = makeEnv();
    const projectDir = makeProjectDir();
    const run = await createRun(projectDir, "exposure", { evidence: true, device: { kind: "desktop", platform: "linux" } }, env);
    const args = ["artifacts", "report", run.runId, "--project-dir", projectDir];
    expect(parseJson(await runCli([...args, "--json"], env))).toMatchObject({
      reportPath: null, shareReportPath: null, shareReportBytes: null, outcome: null, device: { kind: "desktop", platform: "linux" },
    });
    expect((await runCli(args, env)).stdout.trim()).toMatch(/Report: not finalized yet$/);
    const reportPath = path.join(run.dir, "report.html");
    expect(fs.existsSync(reportPath)).toBe(false);
    await recordEvidenceOutcome(projectDir, run.runId, { scenario: "First", status: "fail", inspectedScreenshots: [] }, env);
    await recordEvidenceOutcome(projectDir, run.runId, { scenario: "Checkout", status: "blocked", inspectedScreenshots: [] }, env);
    await run.finish();
    await writeEvidenceReport(run);
    expect(parseJson(await runCli([...args, "--json"], env))).toMatchObject({
      reportPath, shareReportPath: path.join(run.dir, "report-share.html"),
      shareReportBytes: fs.statSync(path.join(run.dir, "report-share.html")).size,
      outcome: { status: "blocked", scenario: "Checkout" },
    });
    const shareReportPath = path.join(run.dir, "report-share.html");
    const shareReportBytes = fs.statSync(shareReportPath).size;
    expect((await runCli(args, env)).stdout.trim().endsWith(`Shareable report: ${shareReportPath} (${shareReportBytes} bytes)`)).toBe(true);
    fs.renameSync(shareReportPath, path.join(run.dir, "saved-share.html"));
    fs.symlinkSync("saved-share.html", shareReportPath);
    expect(parseJson(await runCli([...args, "--json"], env))).toMatchObject({ shareReportPath: null, shareReportBytes: null });
    const listArgs = ["artifacts", "list", "--json", "--project-dir", projectDir];
    expect(parseJson(await runCli(listArgs, env)).runs[0].outcome).toBe("blocked");
    fs.renameSync(reportPath, path.join(run.dir, "saved.html"));
    fs.symlinkSync("saved.html", reportPath);
    expect(parseJson(await runCli([...args, "--json"], env)).reportPath).toBeNull();
    fs.appendFileSync(path.join(run.dir, "actions.jsonl"), "corrupt\n");
    expect(parseJson(await runCli(listArgs, env)).runs[0].outcome).toBeNull();
    const bare = await createRun(projectDir, "bare", { evidence: true }, env);
    await bare.finish();
    const bareArgs = ["artifacts", "report", bare.runId, "--project-dir", projectDir];
    expect((await runCli(bareArgs, env)).stdout).not.toContain("Report:");
    expect(JSON.parse((await runCli([...bareArgs, "--json"], env)).stdout)).toMatchObject({ device: null, reportPath: null, outcome: null });
  }, cliSpawnTimeout(10));


  it("lists runs with artifact counts", async () => {
    const env = makeEnv();
    const projectDir = makeProjectDir();
    writeSyntheticRun(projectDir, "20260609-110000-synthetic", {
      createdAt: "2026-06-09T11:00:00.000Z",
      artifacts: [],
      status: "failed",
    });
    writeSyntheticRun(projectDir, "20260609-120000-synthetic");

    const result = await runCli(
      ["artifacts", "list", "--json", "--project-dir", projectDir],
      env,
    );
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.runs).toEqual([
      {
        source: "lab",
        runId: "20260609-120000-synthetic",
        slug: "synthetic",
        createdAt: "2026-06-09T12:00:00.000Z",
        status: "completed",
        artifacts: 1,
        outcome: null,
      },
      {
        source: "lab",
        runId: "20260609-110000-synthetic",
        slug: "synthetic",
        createdAt: "2026-06-09T11:00:00.000Z",
        status: "failed",
        artifacts: 0,
        outcome: null,
      },
    ]);
  });

  it("renders a markdown report for the latest run by default", async () => {
    const env = makeEnv();
    const projectDir = makeProjectDir();
    writeSyntheticRun(projectDir, "20260609-110000-synthetic", {
      createdAt: "2026-06-09T11:00:00.000Z",
    });
    writeSyntheticRun(projectDir, "20260609-120000-synthetic", {
      sessionId: "desk-12345678",
      evidenceVersion: 1,
      actionLog: "actions.jsonl",
    });
    fs.writeFileSync(
      path.join(
        projectDir,
        ".picklab",
        "runs",
        "20260609-120000-synthetic",
        "actions.jsonl",
      ),
      [
        JSON.stringify({
          actionId: "second",
          source: "mcp",
          tool: "desktop_type",
          startedAt: "2026-06-09T12:00:04.000Z",
          status: "error",
          error: `Authorization: Bearer ${PLANTED_TOKEN}`,
        }),
        JSON.stringify({
          actionId: "first",
          source: "mcp",
          tool: "desktop_click",
          startedAt: "2026-06-09T12:00:03.000Z",
          status: "ok",
        }),
        "",
      ].join("\n"),
    );

    const result = await runCli(
      ["artifacts", "report", "--project-dir", projectDir],
      env,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("# Pickforge Brontes run 20260609-120000-synthetic");
    expect(result.stdout).toContain("- Status: completed");
    expect(result.stdout).toContain("- Session: desk-12345678");
    expect(result.stdout).toContain(
      "- [screenshot] screenshot.png — screenshots/screenshot.png",
    );
    expect(result.stdout.indexOf("Step 1 — mcp / desktop_click")).toBeLessThan(
      result.stdout.indexOf("Step 2 — mcp / desktop_type"),
    );
    expect(result.stdout).toContain("[REDACTED]");
    expect(result.stdout).not.toContain(PLANTED_TOKEN);

    const specific = await runCli(
      [
        "artifacts",
        "report",
        "20260609-110000-synthetic",
        "--project-dir",
        projectDir,
        "--json",
      ],
      env,
    );
    expect(specific.code).toBe(0);
    const report = parseJson(specific);
    expect(report.manifest.runId).toBe("20260609-110000-synthetic");
    expect(report.dir).toBe(
      path.join(projectDir, ".picklab", "runs", "20260609-110000-synthetic"),
    );

    const legacy = await runCli(
      [
        "artifacts",
        "report",
        "20260609-110000-synthetic",
        "--project-dir",
        projectDir,
      ],
      env,
    );
    expect(legacy.code).toBe(0);
    expect(legacy.stdout).not.toContain("## Actions");
  }, cliSpawnTimeout(3));

  it("explicitly recovers orphan reports and returns a shared session index", async () => {
    const env = makeEnv();
    const projectDir = makeProjectDir();
    const runId = "20260609-120000-orphan";
    writeSyntheticRun(projectDir, runId, {
      status: "running", sessionId: "brow-orphan", evidenceVersion: 1, actionLog: "actions.jsonl", artifacts: [],
    });
    const dir = path.join(projectDir, ".picklab", "runs", runId);
    const journal = `${JSON.stringify({
      actionId: "cli", source: "cli", tool: "synthetic", startedAt: "2026-06-09T12:00:00.000Z", status: "ok",
    })}\n`;
    fs.writeFileSync(path.join(dir, "actions.jsonl"), journal);
    const args = ["artifacts", "report", runId, "--project-dir", projectDir, "--json"];
    expect(parseJson(await runCli(args, env)).manifest.status).toBe("running");
    expect(fs.existsSync(path.join(dir, "report.html"))).toBe(false);
    const result = await runCli([...args, "--finalize-orphans"], env);
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.manifest.status).toBe("orphaned");
    expect(report.manifest.artifacts.map((artifact: { path: string }) => artifact.path)).toEqual(["actions.jsonl", "report.html", "report-share.html"]);
    expect(report.recovery.sessions[0].sessionId).toBe("brow-orphan");
    expect(fs.readFileSync(report.recovery.sessions[0].index, "utf8")).toContain(`${runId}/report.html`);
    expect(fs.readFileSync(path.join(dir, "actions.jsonl"), "utf8")).toBe(journal);
    const text = await runCli(["artifacts", "report", "--project-dir", projectDir, "--finalize-orphans"], env);
    expect(text.stdout).toContain("Session index:");
  }, cliSpawnTimeout(3));

  it("fails actionably for a corrupt evidence journal", async () => {
    const env = makeEnv();
    const projectDir = makeProjectDir();
    const runId = "20260609-120000-corrupt";
    writeSyntheticRun(projectDir, runId, {
      evidenceVersion: 1,
      actionLog: "actions.jsonl",
    });
    fs.writeFileSync(
      path.join(projectDir, ".picklab", "runs", runId, "actions.jsonl"),
      '{"actionId":"ok"}\nnot-json\n',
    );

    const result = await runCli(
      ["artifacts", "report", runId, "--project-dir", projectDir, "--json"],
      env,
    );
    expect(result.code).toBe(1);
    const report = parseJson(result);
    expect(report.errors[0]).toContain("Corrupt evidence journal");
  });

  it("fails closed for an unsafe evidence journal", async () => {
    const env = makeEnv();
    const projectDir = makeProjectDir();
    const runId = "20260609-120000-unsafe";
    writeSyntheticRun(projectDir, runId, {
      evidenceVersion: 1,
      actionLog: "actions.jsonl",
    });
    const runDir = path.join(projectDir, ".picklab", "runs", runId);
    fs.symlinkSync(
      path.join(runDir, "manifest.json"),
      path.join(runDir, "actions.jsonl"),
    );

    const result = await runCli(
      ["artifacts", "report", runId, "--project-dir", projectDir, "--json"],
      env,
    );
    expect(result.code).toBe(1);
    expect(parseJson(result).errors.join("\n")).toContain(
      "Unsafe run catalog file",
    );
  });

  it("rejects manifests whose runId escapes the runs directory", async () => {
    const env = makeEnv();
    const projectDir = makeProjectDir();
    writeSyntheticRun(projectDir, "20260609-130000-evil", {
      runId: "../../escape",
      createdAt: "2026-06-09T13:00:00.000Z",
    });

    const open = await runCli(
      [
        "artifacts",
        "open",
        "../../escape",
        "--project-dir",
        projectDir,
        "--json",
      ],
      env,
    );
    expect(open.code).toBe(1);
    const openReport = parseJson(open);
    expect(openReport.dir).toBeUndefined();
    expect(openReport.errors.join("\n")).toContain("Run not found");
    expect(open.stdout).not.toContain(path.join(projectDir, "escape"));

    const latest = await runCli(
      ["artifacts", "report", "--project-dir", projectDir, "--json"],
      env,
    );
    expect(latest.code).toBe(1);
    expect(parseJson(latest).errors.join("\n")).toContain("No runs found");
    expect(latest.stdout).not.toContain(path.join(projectDir, "escape"));
  }, cliSpawnTimeout(2));

  it("prints the run directory for artifacts open without a display", async () => {
    const env = makeEnv();
    const projectDir = makeProjectDir();
    writeSyntheticRun(projectDir, "20260609-120000-synthetic");
    const result = await runCli(
      [
        "artifacts",
        "open",
        "20260609-120000-synthetic",
        "--project-dir",
        projectDir,
        "--json",
      ],
      env,
    );
    expect(result.code).toBe(0);
    const report = parseJson(result);
    expect(report.dir).toBe(
      path.join(projectDir, ".picklab", "runs", "20260609-120000-synthetic"),
    );
    expect(report.opened).toBe(false);

    const human = await runCli(
      [
        "artifacts",
        "open",
        "20260609-120000-synthetic",
        "--project-dir",
        projectDir,
      ],
      env,
    );
    expect(human.code).toBe(0);
    expect(human.stdout.trim()).toBe(report.dir);
  }, cliSpawnTimeout(2));
});

it("records an artifacts outcome through the CLI and refuses unsupported acceptance", async () => {
  const env = makeEnv();
  const projectDir = makeProjectDir();
  const runId = "20260609-120000-acceptance";
  writeSyntheticRun(projectDir, runId, { evidenceVersion: 1, actionLog: "actions.jsonl" });
  const dir = path.join(projectDir, ".picklab", "runs", runId);
  fs.writeFileSync(path.join(dir, "actions.jsonl"), "");
  fs.writeFileSync(path.join(dir, "screenshots/screenshot.png"), PNG_MAGIC);
  const args = ["artifacts", "outcome", runId, "--scenario", `token=${PLANTED_TOKEN}`, "--notes", `token=${PLANTED_TOKEN}`, "--status", "pass", "--inspected", "screenshots/screenshot.png", "--step", "Click submit", "--step", "Check result", "--limitation", "One viewport", "--revision", "abc123", "--json", "--project-dir", projectDir];
  const refused = await runCli(args, env);
  expect(refused.code).toBe(1);
  expect(parseJson(refused).errors.join(" ")).toContain("Recording alone");
  fs.writeFileSync(path.join(dir, "actions.jsonl"), JSON.stringify({ actionId: "click", source: "cli", tool: "desktop_click", status: "ok", startedAt: new Date().toISOString() }) + "\n");
  const accepted = await runCli(args, env);
  expect(accepted.code).toBe(0);
  expect(parseJson(accepted).outcome).toMatchObject({ status: "pass", steps: ["Click submit", "Check result"], limitations: ["One viewport"], revision: "abc123" });
  expect(accepted.stdout).not.toContain(PLANTED_TOKEN);
  expect(fs.readFileSync(path.join(dir, "actions.jsonl"), "utf8")).not.toContain(PLANTED_TOKEN);
  expect(fs.readFileSync(path.join(dir, "report.html"), "utf8")).toContain('class="panel outcome s-pass"');
}, cliSpawnTimeout(2));
