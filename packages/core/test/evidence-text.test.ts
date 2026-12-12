import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendAction,
  beginEvidenceRun,
  detectTextArtifactFormat,
  readActions,
  renderEvidenceHtml,
  renderRunReport,
  saveTextEvidenceArtifact,
  unavailableTextArtifact,
  validTextArtifactRecord,
  type EvidenceAction,
} from "../src/index.js";

let projectDir: string;

beforeEach(async () => {
  projectDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pickforge-evidence-text-"),
  );
  vi.stubEnv("PICKFORGE_STORAGE_MODE", "project-local");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.promises.rm(projectDir, { recursive: true, force: true });
});

describe("evidence text artifacts (#388)", () => {
  it("detects json, html, xml, and plain text formats", () => {
    expect(detectTextArtifactFormat('{"a":1}')).toBe("json");
    expect(detectTextArtifactFormat("<!doctype html><html></html>")).toBe("html");
    expect(detectTextArtifactFormat("<hierarchy/>")).toBe("xml");
    expect(detectTextArtifactFormat("I/App: hello")).toBe("text");
  });

  it("saves redacted inert .txt artifacts and preserves XML password flags", async () => {
    const { run } = await beginEvidenceRun(projectDir, "s1");
    const savedXml = await saveTextEvidenceArtifact(run, {
      actionId: "a1",
      origin: "android-ui-tree",
      content: '<node text="token=TOP_SECRET_1" password="false" />',
      preserveXmlPasswordFlags: true,
    });
    expect(savedXml.record).toMatchObject({
      kind: "tree",
      origin: "android-ui-tree",
      status: "captured",
      path: "logs/android-ui-tree-a1.txt",
      format: "xml",
      mediaType: "text/plain; charset=utf-8",
    });
    expect(validTextArtifactRecord(savedXml.record)).toBe(true);
    const storedXml = await fs.promises.readFile(savedXml.absolutePath!, "utf8");
    expect(storedXml).toContain('password="false"');
    expect(storedXml).toContain("token=[REDACTED]");
    expect(storedXml).not.toContain("TOP_SECRET_1");

    const savedHtml = await saveTextEvidenceArtifact(run, {
      actionId: "a2",
      origin: "lighthouse",
      content: "<!doctype html><html><body><script>alert(1)</script>token=LH_SECRET</body></html>",
    });
    expect(savedHtml.record).toMatchObject({
      kind: "report",
      origin: "lighthouse",
      status: "captured",
      path: "logs/lighthouse-a2.txt",
      format: "html",
    });
    const storedHtml = await fs.promises.readFile(savedHtml.absolutePath!, "utf8");
    expect(storedHtml).not.toContain("LH_SECRET");
  });

  it("records unavailable with redacted reason on oversize payload without writing a file", async () => {
    const { run } = await beginEvidenceRun(projectDir, "s2");
    const over = await saveTextEvidenceArtifact(run, {
      actionId: "a-big",
      origin: "android-logcat",
      content: "x".repeat(200),
      maxBytes: 100,
    });
    expect(over.absolutePath).toBeUndefined();
    expect(over.record).toMatchObject({
      kind: "log",
      origin: "android-logcat",
      status: "unavailable",
      reason: "Text artifact exceeds 4 MiB limit",
    });
    expect(validTextArtifactRecord(over.record)).toBe(true);
    expect(await fs.promises.readdir(path.join(run.dir, "logs"))).toEqual([]);

    const unavail = unavailableTextArtifact(
      "atspi-tree",
      "AT-SPI not enabled\nAuthorization: Bearer SECRET_REASON",
    );
    expect(unavail.reason).not.toContain("SECRET_REASON");
    expect(unavail.reason).not.toContain("\n");
  });

  it("persists textArtifacts in actions.jsonl and renders metadata in markdown and HTML", async () => {
    const { run } = await beginEvidenceRun(projectDir, "s3");
    const saved = await saveTextEvidenceArtifact(run, {
      actionId: "a3",
      origin: "devtools-console",
      content: '[{"type":"error","text":"password=CONSOLE_SECRET"}]',
    });
    const unavail = unavailableTextArtifact("atspi-tree", "AT-SPI unavailable (#359)");
    const action: EvidenceAction = {
      actionId: "a3",
      source: "devtools",
      tool: "chrome_devtools/list_console_messages",
      sessionId: "s3",
      startedAt: new Date().toISOString(),
      status: "ok",
      artifacts: [saved.record.path!],
      textArtifacts: [saved.record, unavail],
    };
    expect((await appendAction(run, action)).outcome).toBe("appended");
    const records = await readActions(run.dir);
    expect(records).toHaveLength(1);
    expect((records[0] as EvidenceAction).textArtifacts).toEqual([saved.record, unavail]);

    const md = renderRunReport(run.manifest, run.dir, records).join("\n");
    expect(md).toContain("log (devtools-console): logs/devtools-console-a3.txt (json,");
    expect(md).toContain("tree (atspi-tree): unavailable: `AT-SPI unavailable (#359)`");

    const html = renderEvidenceHtml(run.manifest, records, new Set());
    expect(html).toContain("devtools-console (log, json): logs/devtools-console-a3.txt");
    expect(html).toContain("atspi-tree (tree): unavailable");
    expect(html).not.toContain("CONSOLE_SECRET");

    const markupReason = unavailableTextArtifact(
      "devtools-console",
      "failed <img src=x onerror=alert(1)> ![pixel](https://evil.example/p.png) with `backtick`",
    );
    const markupAction: EvidenceAction = {
      ...action,
      actionId: "a4",
      textArtifacts: [markupReason],
    };
    const markupMd = renderRunReport(run.manifest, run.dir, [markupAction]).join("\n");
    expect(markupMd).toContain(
      "- log (devtools-console): unavailable: `` failed <img src=x onerror=alert(1)> ![pixel](https://evil.example/p.png) with `backtick` ``",
    );
  });
});
