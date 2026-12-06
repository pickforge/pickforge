import { createHash } from "node:crypto";
import zlib, { crc32, deflateSync } from "node:zlib";
import { encodePng } from "../../desktop-linux/test/png-fixture.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EVIDENCE_REPORT,
  EVIDENCE_SHARE_REPORT,
  MAX_SHARE_IMAGE_BYTES,
  appendAction,
  createRun,
  renderEvidenceHtml,
  renderRunReport,
  reportContentSecurityPolicy,
  writeEvidenceReport,
  type EvidenceAction,
  type EvidenceRecord,
  type EvidenceOutcomeRecord,
  type RunManifest,
} from "../src/index.js";
import { DirHandle } from "../src/dir-handle.js";
import { readBoundedFileIn } from "../src/bounded-read.js";
import { writeEvidenceReportIn, renderEvidenceSessionIndex, MAX_SHARE_INFLATED_IMAGE_BYTES } from "../src/evidence-render.js";

const TOKEN = `ghp_${"a".repeat(36)}`;

let root: string;
let projectDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-evidence-render-"));
  projectDir = path.join(root, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  // Isolate createRun's default storage resolution from the real developer
  // home; the exact mode does not matter to these render-only assertions.
  vi.stubEnv("PICKFORGE_STORAGE_MODE", "project-local");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function action(overrides: Partial<EvidenceAction> = {}): EvidenceAction {
  return {
    actionId: "act-1",
    source: "mcp",
    tool: "desktop_click",
    startedAt: "2026-07-13T12:00:00.000Z",
    status: "ok",
    ...overrides,
  };
}

function evidenceManifest(overrides: Partial<RunManifest> = {}): RunManifest {
  return {
    runId: "20260713-120000-evidence",
    slug: "evidence",
    createdAt: "2026-07-13T12:00:00.000Z",
    status: "completed",
    artifacts: [],
    evidenceVersion: 1,
    actionLog: "actions.jsonl",
    ...overrides,
  };
}


describe("renderRunReport", () => {
  it("renders a deterministic redacted action timeline", () => {
    const lines = renderRunReport(evidenceManifest(), "/tmp/evidence", [
      action({
        actionId: "second",
        tool: "desktop_type",
        startedAt: "2026-07-13T12:00:02.000Z",
        target: { z: 1, a: `token=${TOKEN}` },
      }),
      action({
        actionId: "first",
        startedAt: "2026-07-13T12:00:01.000Z",
      }),
    ]);
    const report = lines.join("\n");

    expect(report.indexOf("Step 1 — mcp / desktop_click")).toBeLessThan(
      report.indexOf("Step 2 — mcp / desktop_type"),
    );
    expect(report).toContain('Target: {"a":"token=[REDACTED]","z":1}');
    expect(report).not.toContain(TOKEN);
  });
});

describe("renderEvidenceHtml", () => {
  it("escapes page-controlled text, redacts secrets, and makes no external requests", () => {
    const html = renderEvidenceHtml(
      evidenceManifest({
        runId: '</title><script src="https://evil.invalid/x.js">boom</script>',
        slug: `token=${TOKEN}`,
      }),
      [
        action({
          source: '<img src="https://evil.invalid/leak">',
          tool: "desktop_type",
          target: { label: "</dd><script>alert(1)</script>" },
          error: `Authorization: Bearer ${TOKEN}`,
          artifacts: [
            "screenshots/good.png",
            "https://evil.invalid/leak.png",
            "screenshots/../../leak.png",
          ],
        }),
      ],
      new Set(["screenshots/good.png"]),
    );

    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("default-src 'none'");
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(html).not.toMatch(/(?:src|href)="https:\/\/evil\.invalid/);
    expect(html).not.toContain(TOKEN);
    expect(html).toContain(
      "&lt;img src=&quot;https://evil.invalid/leak&quot;&gt;",
    );
    expect(html).toContain("&lt;/dd&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain('src="screenshots/good.png"');
    expect(html).not.toContain("../../leak.png");
  });
});

describe("writeEvidenceReport", () => {
  it("writes a static filmstrip and embeds only regular confined screenshots", async () => {
    const run = await createRun(projectDir, "filmstrip", {
      evidence: true,
      now: new Date("2026-07-13T12:00:00.000Z"),
    });
    const good = path.join(run.dir, "screenshots", "good.png");
    const outside = path.join(root, "outside.png");
    fs.writeFileSync(good, "png");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(run.dir, "screenshots", "escape.png"));
    fs.linkSync(outside, path.join(run.dir, "screenshots", "hard.png"));
    await appendAction(
      run,
      action({
        artifacts: [
          "screenshots/good.png",
          "screenshots/escape.png",
          "screenshots/hard.png",
          "screenshots/missing.png",
          "../outside.png",
        ],
      }),
    );

    const reportPath = await writeEvidenceReport(run);
    const html = fs.readFileSync(reportPath, "utf8");

    expect(reportPath).toBe(path.join(run.dir, EVIDENCE_REPORT));
    expect(html).toContain('src="screenshots/good.png"');
    expect(html).not.toContain("escape.png");
    expect(html).not.toContain("hard.png");
    expect(html).not.toContain("missing.png");
    expect(html).not.toContain("../outside.png");
    const manifest = JSON.parse(fs.readFileSync(path.join(run.dir, "manifest.json"), "utf8")) as RunManifest;
    expect(manifest.artifacts.map((artifact) => artifact.path)).toEqual([
      "screenshots/good.png", "actions.jsonl", "report.html", "report-share.html",
    ]);
    expect(manifest.evidenceTruncated).toBe(false);
    expect(
      fs.readdirSync(run.dir).some((name) => name.includes("report.html.tmp")),
    ).toBe(false);
  });

  it("keeps an existing artifact whose name contains a space", async () => {
    const run = await createRun(projectDir, "spaced", { evidence: true });
    const relative = "spaced name.log";
    fs.writeFileSync(path.join(run.dir, relative), "log-body");
    const onDisk = JSON.parse(
      fs.readFileSync(path.join(run.dir, "manifest.json"), "utf8"),
    ) as RunManifest;
    onDisk.artifacts.push({
      type: "log",
      name: relative,
      path: relative,
      createdAt: onDisk.createdAt,
    });
    fs.writeFileSync(
      path.join(run.dir, "manifest.json"),
      `${JSON.stringify(onDisk, null, 2)}\n`,
    );
    await writeEvidenceReport(run);
    const written = JSON.parse(
      fs.readFileSync(path.join(run.dir, "manifest.json"), "utf8"),
    ) as RunManifest;
    expect(written.artifacts.map((artifact) => artifact.path)).toContain(relative);
  });

  it("reconciles truncation and preserves the final lifecycle-record refresh", async () => {
    const run = await createRun(projectDir, "truncated", { evidence: true });
    await appendAction(run, action(), { maxBytes: 1 });
    await run.finish("completed");
    await writeEvidenceReport(run);
    expect(run.manifest.evidenceTruncated).toBe(true);
    expect(run.manifest.artifacts.map((artifact) => artifact.path)).toEqual(["actions.jsonl", "report.html", "report-share.html"]);
    // Session teardown records its final action after finish, then refreshes.
    await appendAction(run, action({ tool: "session_destroy" }));
    await writeEvidenceReport(run);
    expect(fs.readFileSync(path.join(run.dir, "report.html"), "utf8")).toContain("session_destroy");
  });

  it("replaces a planted report symlink without touching its target", async () => {
    const run = await createRun(projectDir, "report-link", { evidence: true });
    const outside = path.join(root, "outside-report.html");
    fs.writeFileSync(outside, "outside-secret");
    const target = path.join(run.dir, EVIDENCE_REPORT);
    fs.symlinkSync(outside, target);

    await writeEvidenceReport(run);

    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toBe("outside-secret");
  });

  it("rejects legacy runs and corrupt evidence journals", async () => {
    const legacy = await createRun(projectDir, "legacy");
    await expect(writeEvidenceReport(legacy)).rejects.toThrow(
      /not an evidence run/,
    );

    const evidence = await createRun(projectDir, "corrupt", { evidence: true });
    fs.writeFileSync(
      path.join(evidence.dir, "actions.jsonl"),
      '{"actionId":"ok"}\nnot-json\n',
    );
    await expect(
      writeEvidenceReport(evidence),
    ).rejects.toThrow(/Corrupt evidence journal/);
  });
});

const SCRIPT = /<script>([\s\S]*?)<\/script>/;

function scriptOf(html: string): string {
  const found = SCRIPT.exec(html);
  expect(found).not.toBeNull();
  return found![1]!;
}

function cspOf(html: string): string {
  const found = /content="([^"]*)"/.exec(html);
  return found![1]!;
}

function outcome(overrides: Partial<EvidenceOutcomeRecord> = {}): EvidenceOutcomeRecord {
  return {
    kind: "outcome",
    recordedAt: "2026-07-13T12:05:00.000Z",
    scenario: "Checkout",
    status: "pass",
    revision: "abc123",
    steps: ["Open the cart", "Pay"],
    inspectedScreenshots: ["screenshots/good.png"],
    limitations: ["No payment provider sandbox"],
    ...overrides,
  };
}

describe("evidence report script pinning", () => {
  it("allows exactly the emitted script through a sha256 CSP source", () => {
    const html = renderEvidenceHtml(evidenceManifest(), []);
    const digest = createHash("sha256")
      .update(scriptOf(html), "utf8")
      .digest("base64");

    expect(cspOf(html)).toBe(
      "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; " +
        `script-src 'sha256-${digest}'; ` +
        "base-uri 'none'; form-action 'none'",
    );
    expect(cspOf(html)).not.toContain("frame-ancestors");
    expect(reportContentSecurityPolicy()).toBe(cspOf(html));
    expect(cspOf(html)).not.toContain("unsafe-eval");
    expect(cspOf(html)).not.toContain("script-src 'unsafe-inline'");
    expect(cspOf(html)).not.toContain("connect-src");
  });

  it("keeps the session index CSP script-free", () => {
    const index = renderEvidenceSessionIndex("s1", []);
    expect(cspOf(index)).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(index).not.toContain("frame-ancestors");
    expect(index).not.toContain("<script");
    expect(index).not.toContain("sha256-");
  });

  it("carries no network, evaluation, or markup-injection primitives", () => {
    const script = scriptOf(renderEvidenceHtml(evidenceManifest(), []));

    for (const banned of [
      "fetch",
      "XMLHttpRequest",
      "WebSocket",
      "eval",
      "Function",
      "import",
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
    ]) {
      expect(script).not.toContain(banned);
    }
  });
});

describe("evidence report device, outcome, and filters", () => {
  it.each([
    ["pass", "Pass"],
  ] as const)("renders the %s outcome state", (status, label) => {
    const html = renderEvidenceHtml(evidenceManifest(), [
      action(),
      outcome({ status }),
    ]);

    expect(html).toContain(`outcome s-${status}`);
    expect(html).toContain(`<span class="pill">${label}</span>`);
    expect(html).toContain("<dt>Inspected captures</dt><dd>1</dd>");
    expect(html).toContain("<li>No payment provider sandbox</li>");
    expect(html).toContain("<dt>Revision</dt><dd>abc123</dd>");
    expect(html).toContain("<dt>Scenario</dt><dd>Checkout</dd>");
  });
});

describe("evidence report recovery states", () => {
  it("states truncation explicitly and keeps the marker card", () => {
    const html = renderEvidenceHtml(evidenceManifest(), [
      action(),
      {
        actionId: "marker",
        evidenceTruncated: true,
        reason: "evidence-cap",
        bytes: 120,
        maxBytes: 100,
        recordedAt: "2026-07-13T12:00:09.000Z",
      },
    ]);

    expect(html).toContain(
      "Recording stopped at the evidence cap. Actions after the truncation marker are missing from this report.",
    );
    expect(html).toContain("Evidence truncated");
    expect(html).toContain("<dt>Bytes</dt><dd>120 / 100</dd>");
  });

  it("states a corrupt, missing, or torn journal explicitly", () => {
    expect(
      renderEvidenceHtml(evidenceManifest({ evidenceRecovery: "missing" }), []),
    ).toContain("Journal is corrupt or missing. Timeline unavailable");
    expect(
      renderEvidenceHtml(evidenceManifest({ evidenceRecovery: "corrupt" }), [
        action(),
      ]),
    ).toContain("journal corrupt after record 1");
    expect(
      renderEvidenceHtml(evidenceManifest({ evidenceRecovery: "torn-tail" }), [
        action(),
      ]),
    ).toContain("Interrupted final journal line omitted from this report");
    expect(
      renderEvidenceHtml(evidenceManifest({ status: "orphaned" }), [action()]),
    ).toContain("Owner unavailable. Recovered evidence is not a successful completion.");
  });

  it("still renders a manifest that predates the evidence marker", () => {
    const html = renderEvidenceHtml(
      {
        runId: "legacy",
        slug: "legacy",
        createdAt: "2026-07-13T12:00:00.000Z",
        status: "completed",
        artifacts: [],
      },
      [action()],
    );

    expect(html).toContain("Run legacy");
    expect(html).toContain("mcp / desktop_click");
  });
});

describe("evidence report escaping, redaction, and determinism", () => {
  it("escapes and redacts device, outcome, and search-indexed text", () => {
    const html = renderEvidenceHtml(
      evidenceManifest({
        device: {
          kind: "unknown",
          browser: '"><script>alert(1)</script>',
          platform: `platform token=${TOKEN}`,
        },
      }),
      [
        action({
          tool: '"><img src=x onerror=alert(1)>',
          target: { note: `target token=${TOKEN}` },
          artifacts: ["screenshots/good.png"],
        }),
        outcome({
          scenario: '"><b>scenario</b>',
          revision: `rev token=${TOKEN}`,
          steps: ['step "><i>one</i>', `step token=${TOKEN}`],
          limitations: [`limit token=${TOKEN}`, '"><u>limit</u>'],
          notes: `note token=${TOKEN}`,
        }),
      ],
      new Set(["screenshots/good.png"]),
    );

    expect(html).not.toContain(TOKEN);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>scenario</b>");
    expect(html).not.toContain("<i>one</i>");
    expect(html).not.toContain("<u>limit</u>");
    expect(html).toContain("&lt;b&gt;scenario&lt;/b&gt;");
    expect(html).toContain("limit token=[REDACTED]");
    // The search index is an escaped, lowercased attribute, never raw markup.
    expect(html).toMatch(/data-search="[^"<>]*"/);
    expect(html).toContain('data-search="step 1 mcp / &quot;&gt;&lt;img');
    expect(html.match(/<script>/g)).toHaveLength(1);
  });
});

describe("evidence report filtering and index hardening", () => {
  const AWS_KEY = `AKIA${"IOSFODNN7EXAMP"}LE`;

  it("redacts case-sensitive credentials before lowercasing the search index", () => {
    const html = renderEvidenceHtml(
      evidenceManifest(),
      [
        action({
          artifacts: [`screenshots/${AWS_KEY}.png`],
          target: { bucket: `key ${AWS_KEY}` },
          error: `denied for ${AWS_KEY}`,
        }),
      ],
      new Set([`screenshots/${AWS_KEY}.png`]),
    );

    expect(html).not.toContain(AWS_KEY);
    expect(html).not.toContain(AWS_KEY.toLowerCase());
    expect(html).toContain("[redacted]");
  });

  it("keeps a redacted outcome scenario out of the lowercased index", () => {
    const html = renderEvidenceHtml(evidenceManifest(), [
      action(),
      outcome({
        scenario: `Checkout with ${AWS_KEY}`,
        steps: [`Paste ${AWS_KEY}`],
        limitations: [`Sandbox key ${AWS_KEY}`],
      }),
    ]);

    expect(html).not.toContain(AWS_KEY);
    expect(html).not.toContain(AWS_KEY.toLowerCase());
  });
});


// Sanitized, full-resolution 1x1 PNG. No customer captures belong in fixtures.
const FIXTURE_PNG = encodePng(1, 1, Buffer.alloc(3));

function pngWithData(data: Buffer): Buffer {
  return encodePng(1, 1, Buffer.alloc(3), [{ type: "pfGx", data }]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)) >>> 0, chunk.length - 4);
  return chunk;
}

function pngWithStream(parts: readonly Buffer[], header = FIXTURE_PNG.subarray(16, 29)): Buffer {
  const palette = header[9] === 3 ? [pngChunk("PLTE", Buffer.alloc(3))] : [];
  return Buffer.concat([
    FIXTURE_PNG.subarray(0, 8), pngChunk("IHDR", header), ...palette,
    ...parts.map((part) => pngChunk("IDAT", part)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function changedPngHeader(offset: number, value: number): Buffer {
  const header = Buffer.from(FIXTURE_PNG.subarray(16, 29));
  header[offset] = value;
  return header;
}

function adam7Png(width: number, height: number): Buffer {
  const header = changedPngHeader(12, 1);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  const raw: number[] = [];
  for (const [x, y, dx, dy] of [
    [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
    [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
  ]) {
    if (x >= width) continue;
    for (let row = y; row < height; row += dy) {
      raw.push(0); // No filter; write each RGB pixel belonging to this pass.
      for (let column = x; column < width; column += dx) raw.push(column, row, 0);
    }
  }
  const compressed = deflateSync(Buffer.from(raw));
  // Deliberately split the zlib stream across PNG chunks.
  return pngWithStream([compressed.subarray(0, 3), compressed.subarray(3)], header);
}

function imagePayloads(html: string): Record<string, string> {
  const json = html.match(/<script type="application\/json" id="image-data">([^<]*)<\/script>/)?.[1];
  expect(json).toBeDefined();
  return JSON.parse(json!);
}

async function exportFixture(records: EvidenceRecord[], files: Record<string, Buffer> = {}) {
  const run = await createRun(projectDir, "share", { evidence: true, device: {
    kind: "mobile-emulation", platform: "linux", browser: "Chromium", viewport: { width: 390, height: 844 },
  } });
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(run.dir, "screenshots", name), bytes);
  const journal = path.join(run.dir, "actions.jsonl");
  fs.writeFileSync(journal, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return { run, journal };
}

describe("standalone evidence report", () => {
  it("embeds unique original payloads once and keeps context, redaction, CSP and offline links", async () => {
    // This credential-shaped base64 must survive even though text redaction removes it.
    const base64Key = `AKIA${"A".repeat(16)}`;
    // Ancillary data starts at byte 41. Pad to a base64 boundary and keep
    // credential-shaped text between slashes so text redaction would corrupt it.
    const second = pngWithData(Buffer.concat([
      Buffer.alloc(1), Buffer.alloc(3, 255), Buffer.from(base64Key, "base64"), Buffer.alloc(3, 255),
    ]));
    const records: EvidenceRecord[] = [
      action({ artifacts: ["screenshots/one.png", "screenshots/one.png", "screenshots/copy.png"],
        tool: '"><img onerror=alert(1)>', target: { caption: `日本語 café token=${TOKEN}` }, error: "</script>" }),
      action({ actionId: "second", startedAt: "2026-07-13T12:01:00.000Z", tool: "browser_screenshot", artifacts: ["screenshots/two.png"] }),
      outcome({ scenario: "支払い café", inspectedScreenshots: ["screenshots/one.png"], revision: "abc123", steps: ["Open cart", "Confirm"], notes: `token=${TOKEN}` }),
      outcome({ scenario: "Refund", status: "fail", inspectedScreenshots: ["screenshots/two.png"], limitations: ["</script>", "Untested tablet"], recordedAt: "2026-07-13T12:06:00.000Z" }),
      outcome({ scenario: "Blocked flow", status: "blocked", inspectedScreenshots: [], recordedAt: "2026-07-13T12:07:00.000Z" }),
    ];
    const { run, journal } = await exportFixture(records, { "one.png": FIXTURE_PNG, "copy.png": FIXTURE_PNG, "two.png": second });
    const originals = [journal, ...["one.png", "copy.png", "two.png"].map((name) => path.join(run.dir, "screenshots", name))]
      .map((file) => ({ file, bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs }));
    await writeEvidenceReport(run);
    const sharePath = path.join(run.dir, EVIDENCE_SHARE_REPORT);
    const copied = path.join(root, "unrelated", EVIDENCE_SHARE_REPORT);
    fs.mkdirSync(path.dirname(copied));
    fs.copyFileSync(sharePath, copied);
    expect(fs.readdirSync(path.dirname(copied))).toEqual([EVIDENCE_SHARE_REPORT]);
    const html = fs.readFileSync(copied, "utf8");
    const payloads = imagePayloads(html);
    expect(Object.keys(payloads)).toHaveLength(2);
    for (const original of [FIXTURE_PNG, second]) {
      const hash = createHash("sha256").update(original).digest("hex");
      expect(payloads[hash]).toBe(original.toString("base64"));
      expect(Buffer.from(payloads[hash]!, "base64")).toEqual(original);
      expect(html.split(payloads[hash]!).length - 1).toBe(1);
      expect(payloads[hash]).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    }
    expect(second.toString("base64")).toContain(`/${base64Key}`);
    expect(html.match(/data-img="/g)).toHaveLength(8); // Each gallery reference has an inspect reference.
    expect(html).not.toContain(TOKEN);
    expect(html).toContain("token=[REDACTED]");
    expect(html).toContain("日本語 café");
    expect(html).toContain("支払い café");
    for (const status of ["pass", "fail", "blocked"]) expect(html).toContain(`panel outcome s-${status}`);
    for (const text of ["abc123", "Chromium", "390x844", "Open cart", "Untested tablet", "Actual size", "Action timeline"]) expect(html).toContain(text);
    expect(html).toContain("&lt;/script&gt;");
    expect(html).toContain("&lt;img onerror");
    expect(html).toContain('<p class="warn no-js">JavaScript is required to display embedded captures. Report text remains readable.</p>');
    expect(html).not.toContain("<noscript>");
    expect(html).toContain("body.js .no-js{display:none}");
    expect(html).toContain("This file is self-contained");
    expect(html).toContain("Limits: 32 MiB per image and 256 MiB total");
    expect(html).toContain(`${FIXTURE_PNG.length + second.length} B before base64`);
    expect(html).toContain("Original screenshots, manifest.json and actions.jsonl remain the authoritative evidence");
    expect(html).toContain("report.html, manifest.json and actions.jsonl are not included as attachments");
    expect(html).not.toContain("Open original");
    // Inspect actual URL attributes; base64 can naturally contain two slashes.
    expect(html).not.toMatch(/(?:src|href)="(?!#)[^"]*"/);
    expect(html).not.toMatch(/https?:|url\(|(?:src|href)="\/\//);
    const script = scriptOf(html);
    const hash = createHash("sha256").update(script).digest("base64");
    expect(html).toContain(`default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'`);
    expect(html.match(/<script>/g)).toHaveLength(1);
    for (const original of originals) {
      expect(fs.readFileSync(original.file)).toEqual(original.bytes);
      expect(fs.statSync(original.file).mtimeMs).toBe(original.mtime);
    }
    expect(run.manifest.artifacts.map((artifact) => artifact.path)).toContain(EVIDENCE_SHARE_REPORT);
    const linked = fs.readFileSync(path.join(run.dir, EVIDENCE_REPORT), "utf8");
    expect(linked).toBe(renderEvidenceHtml(run.manifest, records, new Set(["screenshots/one.png", "screenshots/copy.png", "screenshots/two.png"])));
  });

  it("discloses unsafe, unsupported, missing and over-cap references instead of embedding them", async () => {
    const paths = ["../outside.png", "/absolute.png", "screenshots/link.png", "screenshots/hard.png", "screenshots/missing.png", "screenshots/text.png", "screenshots/large.png", "screenshots/file.jpg", "logs/note.txt", "logs/../outside.png"];
    const { run } = await exportFixture([action({ artifacts: paths }), outcome({ inspectedScreenshots: ["screenshots/outcome-missing.png"] })], { "text.png": Buffer.from("not PNG"), "file.jpg": FIXTURE_PNG });
    const outside = path.join(root, "outside.png");
    fs.writeFileSync(outside, FIXTURE_PNG);
    fs.symlinkSync(outside, path.join(run.dir, "screenshots/link.png"));
    fs.linkSync(outside, path.join(run.dir, "screenshots/hard.png"));
    const large = path.join(run.dir, "screenshots/large.png");
    fs.writeFileSync(large, FIXTURE_PNG);
    fs.truncateSync(large, MAX_SHARE_IMAGE_BYTES + 1);
    const dir = await DirHandle.open(run.dir);
    try {
      await writeEvidenceReportIn(dir, run.manifest, [action({ artifacts: paths }), outcome({ inspectedScreenshots: ["screenshots/outcome-missing.png"] })]);
    } finally { await dir.close(); }
    const html = fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8");
    expect(imagePayloads(html)).toEqual({});
    for (const relative of [...paths, "screenshots/outcome-missing.png"]) expect(html).toContain(relative);
    for (const reason of ["Unsafe or unsupported", "without symlinks or hardlinks", "Missing file", "PNG signature missing", "Over per-image cap"]) expect(html).toContain(reason);
    expect(html).toContain("logs/note.txt: Not a screenshot; only screenshots/*.png are embedded");
    expect(html).toContain("../outside.png: Unsafe or unsupported screenshot path");
    expect(html).toContain("/absolute.png: Unsafe or unsupported screenshot path");
    expect(html).not.toMatch(/(?:src|href)="(?!#)/);
  });

  it("includes manifest-only screenshots and discloses non-screenshot artifacts", async () => {
    const { run } = await exportFixture([], { "orphan.png": FIXTURE_PNG });
    run.manifest.artifacts = ["screenshots/orphan.png", "notes.log"].map((relative) => ({
      type: "other", name: path.basename(relative), path: relative, createdAt: run.manifest.createdAt,
    }));
    fs.writeFileSync(path.join(run.dir, "notes.log"), "sanitized notes");
    const dir = await DirHandle.open(run.dir);
    try { await writeEvidenceReportIn(dir, run.manifest, []); } finally { await dir.close(); }
    const html = fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8");
    expect(Object.values(imagePayloads(html))).toEqual([FIXTURE_PNG.toString("base64")]);
    expect(html).toContain("Recorded screenshot");
    expect(html).toContain("notes.log: Not a screenshot; only screenshots/*.png are embedded");
    expect(html).not.toMatch(/step 0|Step 0/);
    expect(html).toContain('aria-label="Inspect capture screenshots/orphan.png"');
    expect(html).toContain('<b>Recorded screenshot</b>');
    expect(html).toContain('aria-label="Recorded screenshot"');
    expect(html.match(/alt="Recorded screenshot"/g)).toHaveLength(2);
    expect(html).not.toContain("Recorded screenshot, Recorded screenshot");
  });

  it("discloses a missing screenshot directory and bounded-read failures", async () => {
    const { run } = await exportFixture([action({ artifacts: ["screenshots/good.png"] })], { "good.png": FIXTURE_PNG });
    const read = vi.spyOn(await import("../src/bounded-read.js"), "readBoundedFileIn").mockRejectedValueOnce(new Error("changed"));
    await writeEvidenceReport(run);
    read.mockRestore();
    expect(fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8")).toContain("File unreadable, changed, or unsafe during bounded read");
    fs.renameSync(path.join(run.dir, "screenshots"), path.join(run.dir, "saved-screenshots"));
    await writeEvidenceReport(run);
    expect(fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8")).toContain("Screenshot directory missing or unsafe");
  });

  it("caps total unique bytes and still includes duplicates at the cap", async () => {
    const names = Array.from({ length: 10 }, (_, index) => `cap-${index}.png`);
    const { run } = await exportFixture([action({ artifacts: names.map((name) => `screenshots/${name}`) })],
      Object.fromEntries(names.map((name) => [name, FIXTURE_PNG])));
    // Model full-size reads with one reusable buffer. Encoding is stubbed here
    // to keep this budget test from writing a 350 MiB report; fidelity is tested above.
    const image = pngWithData(Buffer.alloc(MAX_SHARE_IMAGE_BYTES - FIXTURE_PNG.length - 12));
    const dataEnd = 41 + image.readUInt32BE(33);
    expect(image.length).toBe(MAX_SHARE_IMAGE_BYTES);
    image.toString = (encoding, start, end) => encoding === "base64"
      ? FIXTURE_PNG.toString("base64")
      : Buffer.prototype.toString.call(image, encoding, start, end);
    let index = 0;
    const read = vi.spyOn(await import("../src/bounded-read.js"), "readBoundedFileIn").mockImplementation(async () => {
      image[dataEnd - 1] = index === 9 ? 0 : index;
      image.writeUInt32BE(crc32(image.subarray(37, dataEnd)) >>> 0, dataEnd);
      index += 1;
      return image;
    });
    try { await writeEvidenceReport(run); } finally { read.mockRestore(); }
    const html = fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8");
    expect(Object.keys(imagePayloads(html))).toHaveLength(8);
    expect(html).toContain("cap-8.png: Over total image cap (256.0 MiB)");
    expect(html).not.toContain("cap-9.png: Over total");
    expect(html).toContain("9 capture file(s) embedded as 8 unique image(s), 256.0 MiB");
  });

  it.each([
    ["truncated chunk", FIXTURE_PNG.subarray(0, -5)],
    ["truncated zlib with valid chunk CRC", pngWithStream([deflateSync(Buffer.alloc(4)).subarray(0, -1)])],
    ["deflate bomb exceeding expected size", pngWithStream([deflateSync(Buffer.alloc(1024 * 1024))])],
  ])("discloses %s PNGs without embedding them", async (_name, bytes) => {
    const { run } = await exportFixture([action({ artifacts: ["screenshots/invalid.png", "screenshots/good.png"] })], {
      "invalid.png": bytes, "good.png": FIXTURE_PNG,
    });
    await writeEvidenceReport(run);
    const html = fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8");
    expect(Object.values(imagePayloads(html))).toEqual([FIXTURE_PNG.toString("base64")]);
    expect(html).toContain("screenshots/invalid.png: Incomplete or corrupt PNG");
    expect(fs.readFileSync(path.join(run.dir, "screenshots/invalid.png"))).toEqual(bytes);
  });

  it("rejects huge dimensions before inflating even a small compressed bomb", async () => {
    const header = Buffer.from(FIXTURE_PNG.subarray(16, 29));
    header.writeUInt32BE(32768, 0);
    header.writeUInt32BE(32768, 4);
    expect(32768 * (1 + 32768 * 3)).toBeGreaterThan(MAX_SHARE_INFLATED_IMAGE_BYTES);
    expect(MAX_SHARE_INFLATED_IMAGE_BYTES).toBe(1024 ** 3);
    const bytes = pngWithStream([deflateSync(Buffer.alloc(1024 * 1024))], header);
    const { run } = await exportFixture([action({ artifacts: ["screenshots/huge.png"] })], { "huge.png": bytes });
    const inflate = vi.spyOn(zlib, "inflateSync");
    try {
      await writeEvidenceReport(run);
      expect(inflate).not.toHaveBeenCalled();
    } finally { inflate.mockRestore(); }
    const html = fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8");
    expect(imagePayloads(html)).toEqual({});
    expect(html).toContain("screenshots/huge.png: Incomplete or corrupt PNG");
    expect(fs.readFileSync(path.join(run.dir, "screenshots/huge.png"))).toEqual(bytes);
  });

  it.each([[9, 9]])("embeds a valid %ix%i Adam7 PNG unchanged", async (width, height) => {
    const bytes = adam7Png(width, height);
    const { run } = await exportFixture([action({ artifacts: ["screenshots/adam7.png"] })], { "adam7.png": bytes });
    await writeEvidenceReport(run);
    const html = fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8");
    expect(Object.values(imagePayloads(html))).toEqual([bytes.toString("base64")]);
    expect(html).toContain("Not included: none.");
    expect(fs.readFileSync(path.join(run.dir, "screenshots/adam7.png"))).toEqual(bytes);
  });

  it.each([
    [2, 8, 3], [6, 8, 4],
  ])("accepts color type %i at bit depth %i with %i samples", async (color, depth, samples) => {
    const header = changedPngHeader(9, color);
    header[8] = depth;
    header.writeUInt32BE(3, 0);
    header.writeUInt32BE(2, 4);
    const bytes = pngWithStream([deflateSync(Buffer.alloc(2 * (1 + Math.ceil(3 * depth * samples / 8))))], header);
    const { run } = await exportFixture([action({ artifacts: ["screenshots/color.png"] })], { "color.png": bytes });
    await writeEvidenceReport(run);
    const html = fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8");
    expect(Object.values(imagePayloads(html))).toEqual([bytes.toString("base64")]);
    expect(html).toContain("Not included: none.");
  });

  it("enforces a bounded read cap and single-link rule at the opened file", async () => {
    const { run } = await exportFixture([], { "one.png": FIXTURE_PNG });
    const dir = await DirHandle.open(path.join(run.dir, "screenshots"));
    try {
      await expect(readBoundedFileIn(dir, "one.png", Date.now() + 5000, { maxBytes: 8, singleLink: true })).rejects.toThrow("exceeds 8 bytes");
      fs.linkSync(path.join(run.dir, "screenshots/one.png"), path.join(run.dir, "screenshots/copy.png"));
      await expect(readBoundedFileIn(dir, "one.png", Date.now() + 5000, { singleLink: true })).rejects.toThrow("single-link");
    } finally { await dir.close(); }
  });
});

describe("pointer markers against the PNG on disk", () => {
  const pointerAction = (name: string, width = 4, height = 3) => action({
    actionId: name, inputState: "completed", target: { x: 1, y: 1, coordinateSpace: "xvfb-root" },
    artifacts: [`screenshots/${name}.png`], captures: [{ path: `screenshots/${name}.png`, phase: "after", width, height }],
  });
  it("marks only captures whose link size equals a fully valid PNG", async () => {
    const png = encodePng(4, 3, Buffer.alloc(36));
    const files = {
      "match.png": png, "cropped.png": encodePng(3, 3, Buffer.alloc(27)), "text.png": Buffer.from("not a png"),
      "short.png": png.subarray(0, 20), "header.png": png.subarray(0, 33),
    };
    const records = Object.keys(files).map((file, index) =>
      ({ ...pointerAction(file.slice(0, -4)), startedAt: `2026-07-13T12:00:0${index}.000Z` }));
    const { run } = await exportFixture(records, files);
    const originals = Object.keys(files).map((name) => fs.readFileSync(path.join(run.dir, "screenshots", name)));
    await writeEvidenceReport(run);
    const hash = createHash("sha256").update(png).digest("hex");
    for (const [report, image] of [[EVIDENCE_REPORT, 'src="screenshots/match.png"'], [EVIDENCE_SHARE_REPORT, `data-img="${hash}"`]] as const) {
      const html = fs.readFileSync(path.join(run.dir, report), "utf8");
      expect(html).toContain(`<span class="stage framed"><span class="image-frame" style="--w:4;--h:3"><img ${image}`);
      // Each marked capture renders in the gallery and in its inspect view.
      expect(html.split('<circle class="s" r="7"/>').length - 1).toBe(2);
      expect(html.split("Pointer: click at 1, 1 · after · completed").length - 1).toBe(2);
    }
    const local = fs.readFileSync(path.join(run.dir, EVIDENCE_REPORT), "utf8");
    for (const name of ["cropped", "text", "short", "header"]) expect(local).toContain(`<span class="stage"><img src="screenshots/${name}.png"`);
    const shared = fs.readFileSync(path.join(run.dir, EVIDENCE_SHARE_REPORT), "utf8");
    for (const name of ["short", "header"]) expect(shared).toContain(`screenshots/${name}.png: Incomplete or corrupt PNG`);
    Object.keys(files).forEach((name, index) => expect(fs.readFileSync(path.join(run.dir, "screenshots", name))).toEqual(originals[index]));
  });
});
