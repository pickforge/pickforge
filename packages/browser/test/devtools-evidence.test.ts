import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  listRuns,
  readActions,
  saveProjectConfig,
  type EvidenceAction,
} from "@pickforge/lab-core";
import { createDevtoolsEvidenceRecorder } from "../src/devtools-evidence.js";
import type { JsonRpcMessage } from "../src/ndjson.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SECRET = "pickforge-lab-devtools-secret";
let projectDir: string;

beforeEach(async () => {
  projectDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pickforge-lab-devtools-evidence-"),
  );
  // These tests assert against the literal `.picklab/runs` layout.
  vi.stubEnv("PICKFORGE_STORAGE_MODE", "project-local");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.promises.rm(projectDir, { recursive: true, force: true });
});

function call(
  id: string | number,
  name: string,
  args: Record<string, unknown>,
): JsonRpcMessage {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  };
}

function response(
  id: string | number,
  result: Record<string, unknown>,
): JsonRpcMessage {
  return { jsonrpc: "2.0", id, result };
}

async function recorder(reportFailure?: (detail: string) => void) {
  const created = await createDevtoolsEvidenceRecorder({
    projectDir,
    sessionId: "browser-evidence",
    reportFailure,
  });
  expect(created).toBeDefined();
  return created!;
}

async function actions(): Promise<EvidenceAction[]> {
  const [manifest] = await listRuns(projectDir);
  expect(manifest).toBeDefined();
  const records = await readActions(
    path.join(projectDir, ".picklab", "runs", manifest!.runId),
  );
  return records.filter(
    (record): record is EvidenceAction => "tool" in record,
  );
}

describe("DevTools evidence recorder", () => {
  it("correlates tool responses without persisting typed values or URL queries", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(
      call(1, "fill", { uid: "1_1", value: SECRET }),
    );
    await evidence.afterResponse(response(1, { content: [] }));
    await evidence.beforeForward(
      call(2, "navigate_page", {
        type: "url",
        url: `https://user:${SECRET}@example.com/path?token=${SECRET}#hash`,
      }),
    );
    await evidence.afterResponse(response(2, { content: [] }));

    const records = await actions();
    expect(records).toMatchObject([
      {
        source: "devtools",
        tool: "chrome_devtools/fill",
        status: "ok",
        target: {
          selector: "1_1",
          length: SECRET.length,
          inputType: "other",
        },
      },
      {
        source: "devtools",
        tool: "chrome_devtools/navigate_page",
        status: "ok",
        target: { name: "url", url: "https://example.com/path" },
      },
    ]);
    expect(JSON.stringify(records)).not.toContain(SECRET);
  });

  it("records redacted JSON-RPC and tool-result failures", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(call(1, "click", { uid: "button" }));
    await evidence.afterResponse({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32_000, message: `token=${SECRET}` },
    });
    await evidence.beforeForward(call(2, "hover", { uid: "card" }));
    await evidence.afterResponse(
      response(2, {
        isError: true,
        content: [{ type: "text", text: `Authorization: Bearer ${SECRET}` }],
      }),
    );

    const records = await actions();
    expect(records).toMatchObject([
      { tool: "chrome_devtools/click", status: "error", error: "DevTools tool failed" },
      { tool: "chrome_devtools/hover", status: "error" },
    ]);
    expect(JSON.stringify(records)).not.toContain(SECRET);
  });

  it("associates only explicit inline PNG screenshots", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(call(1, "take_screenshot", {}));
    await evidence.afterResponse(
      response(1, {
        content: [
          { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
        ],
      }),
    );

    const [record] = await actions();
    expect(record?.artifacts).toHaveLength(1);
    const [relative] = record!.artifacts!;
    expect(relative).toMatch(/^screenshots\/devtools-.+\.png$/);
    expect(fs.readFileSync(path.join(projectDir, ".picklab", "runs", (await listRuns(projectDir))[0]!.runId, relative!))).toEqual(PNG);
  });

  it("records only sanitized failed network and relevant console diagnostics", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(call(1, "list_network_requests", {}));
    await evidence.afterResponse(
      response(1, {
        content: [],
        structuredContent: {
          networkRequests: [
            { method: "GET", url: "https://example.com/ok?token=secret", status: "200" },
            {
              method: "POST",
              url: `https://example.com/fail?token=${SECRET}`,
              status: "503",
              requestHeaders: { authorization: SECRET },
              responseBody: SECRET,
            },
            { method: "GET", url: "https://example.com/offline", status: `net::${SECRET}` },
            {
              method: "GET",
              url: "https://example.com/missing?private=value",
              status: 404,
              resourceType: "fetch",
              durationMs: 12.4,
            },
            {
              method: "GET",
              url: "https://example.com/dns",
              status: "net::ERR_NAME_NOT_RESOLVED",
            },
          ],
          consoleMessages: [
            { type: "log", text: SECRET },
            { type: "warning", text: `token=${SECRET}` },
            { type: "error", text: `Authorization: Bearer ${SECRET}` },
          ],
        },
      }),
    );

    const records = await actions();
    expect(records).toHaveLength(7);
    expect(records.slice(1)).toMatchObject([
      {
        tool: "network_failure",
        target: { method: "POST", url: "https://example.com/fail", status: 503 },
      },
      {
        tool: "network_failure",
        target: { method: "GET", url: "https://example.com/offline" },
      },
      {
        tool: "network_failure",
        target: {
          method: "GET",
          url: "https://example.com/missing",
          status: 404,
          resourceType: "fetch",
          durationMs: 12,
        },
      },
      {
        tool: "network_failure",
        target: {
          method: "GET",
          url: "https://example.com/dns",
          error: "net::ERR_NAME_NOT_RESOLVED",
        },
      },
      {
        tool: "console_message",
        target: { role: "warning" },
        error: "Console warning",
      },
      {
        tool: "console_message",
        target: { role: "error" },
        error: "Console error",
      },
    ]);
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("requestHeaders");
    expect(serialized).not.toContain("responseBody");
  });

  it("flushes unanswered calls without persisting raw arguments", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(call(7, "press_key", { key: SECRET }));

    await evidence.flushPending("timeout");

    const [record] = await actions();
    expect(record).toMatchObject({
      tool: "chrome_devtools/press_key",
      status: "timeout",
      target: { length: SECRET.length, inputType: "other" },
    });
    expect(JSON.stringify(record)).not.toContain(SECRET);
  });

  it("handles aggregate typing, coordinates, and unsafe tool names", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(
      call(1, "fill_form", {
        elements: [
          { uid: "a", value: SECRET },
          { uid: "b", value: "two" },
          null,
          { uid: "ignored", value: 42 },
        ],
      }),
    );
    await evidence.afterResponse(response(1, { content: [] }));
    await evidence.beforeForward(call(2, `bad\n${SECRET}`, { x: 10, y: 20 }));
    await evidence.afterResponse(response(2, { content: [] }));
    await evidence.beforeForward(call(3, "click", { uid: SECRET }));
    await evidence.afterResponse(response(3, { content: [] }));
    await evidence.beforeForward(
      call(4, "navigate_page", {
        type: SECRET,
        url: `https://example.com/safe?secret=${SECRET}`,
      }),
    );
    await evidence.afterResponse(response(4, { content: [] }));
    await evidence.beforeForward(call(5, SECRET, {}));
    await evidence.afterResponse(response(5, { content: [] }));

    expect(await actions()).toMatchObject([
      {
        tool: "chrome_devtools/fill_form",
        target: {
          length: SECRET.length + 3,
          inputType: "other",
          fieldCount: 2,
        },
      },
      {
        tool: "chrome_devtools/unknown",
        target: { x: 10, y: 20 },
      },
      {
        tool: "chrome_devtools/click",
      },
      {
        tool: "chrome_devtools/navigate_page",
        target: { url: "https://example.com/safe" },
      },
      {
        tool: "chrome_devtools/unknown",
      },
    ]);
    expect(JSON.stringify(await actions())).not.toContain(SECRET);
  });

  it("rejects a swapped screenshot directory without writing outside the run", async () => {
    const failures: string[] = [];
    const evidence = await recorder((detail) => failures.push(detail));
    const [manifest] = await listRuns(projectDir);
    const runDir = path.join(
      projectDir,
      ".picklab",
      "runs",
      manifest!.runId,
    );
    const outside = path.join(projectDir, "outside");
    await fs.promises.mkdir(outside);
    await fs.promises.rm(path.join(runDir, "screenshots"), {
      recursive: true,
    });
    await fs.promises.symlink(outside, path.join(runDir, "screenshots"));

    await evidence.beforeForward(call(1, "take_screenshot", {}));
    await evidence.afterResponse(
      response(1, {
        content: [
          { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
        ],
      }),
    );

    expect(await fs.promises.readdir(outside)).toEqual([]);
    expect((await actions())[0]?.artifacts).toBeUndefined();
    expect(failures).toHaveLength(1);
  });

  it("removes inline screenshots rejected by the evidence cap", async () => {
    const evidence = await createDevtoolsEvidenceRecorder({
      projectDir,
      sessionId: "browser-capped",
      maxBytes: 1,
    });
    expect(evidence).toBeDefined();
    await evidence!.beforeForward(call(1, "take_screenshot", {}));
    await evidence!.afterResponse(
      response(1, {
        content: [
          { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
        ],
      }),
    );

    const [manifest] = await listRuns(projectDir);
    const screenshots = await fs.promises.readdir(
      path.join(projectDir, ".picklab", "runs", manifest!.runId, "screenshots"),
    );
    expect(screenshots).toEqual([]);
  });

  it("keeps inline screenshots whose action crosses the evidence cap", async () => {
    const evidence = await createDevtoolsEvidenceRecorder({
      projectDir,
      sessionId: "browser-truncated",
      maxBytes: PNG.length + 50,
    });
    expect(evidence).toBeDefined();
    await evidence!.beforeForward(call(1, "take_screenshot", {}));
    await evidence!.afterResponse(
      response(1, {
        content: [
          { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
        ],
      }),
    );

    const [record] = await actions();
    expect(record?.artifacts).toHaveLength(1);
    const [manifest] = await listRuns(projectDir);
    expect(
      fs.existsSync(
        path.join(
          projectDir,
          ".picklab",
          "runs",
          manifest!.runId,
          record!.artifacts![0]!,
        ),
      ),
    ).toBe(true);
  });
  it("is disabled by project configuration", async () => {
    await saveProjectConfig(projectDir, { evidence: { enabled: false } });

    expect(
      await createDevtoolsEvidenceRecorder({
        projectDir,
        sessionId: "browser-disabled",
      }),
    ).toBeUndefined();
    expect(await listRuns(projectDir)).toEqual([]);
  });

  it("reports evidence-write failures without rejecting relay hooks", async () => {
    const failures: string[] = [];
    const evidence = await recorder((detail) => failures.push(detail));
    await evidence.beforeForward(call(1, "click", { uid: "button" }));
    const [manifest] = await listRuns(projectDir);
    await fs.promises.rm(
      path.join(projectDir, ".picklab", "runs", manifest!.runId),
      { recursive: true, force: true },
    );

    await expect(
      evidence.afterResponse(response(1, { content: [] })),
    ).resolves.toBeUndefined();
    expect(failures).toHaveLength(1);
  });

  it("captures redacted accessibility snapshot, console messages, and Lighthouse report (#388)", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(call(1, "take_snapshot", {}));
    await evidence.afterResponse(
      response(1, {
        content: [{ type: "text", text: `RootWebArea "App" token=${SECRET}` }],
      }),
    );
    await evidence.beforeForward(call(2, "list_console_messages", {}));
    await evidence.afterResponse(
      response(2, {
        content: [],
        structuredContent: {
          consoleMessages: [{ type: "log", text: `Authorization: Bearer ${SECRET}` }],
        },
      }),
    );
    await evidence.beforeForward(call(3, "lighthouse_audit", {}));
    await evidence.afterResponse(
      response(3, {
        content: [
          {
            type: "text",
            text: `<!doctype html><html><body><script>x</script>password=${SECRET}</body></html>`,
          },
        ],
      }),
    );

    const records = await actions();
    const [manifest] = await listRuns(projectDir);
    const runDir = path.join(projectDir, ".picklab", "runs", manifest!.runId);
    const snap = records.find((r) => r.tool === "chrome_devtools/take_snapshot");
    const cons = records.find((r) => r.tool === "chrome_devtools/list_console_messages");
    const lh = records.find((r) => r.tool === "chrome_devtools/lighthouse_audit");

    expect(snap?.textArtifacts?.[0]).toMatchObject({
      kind: "tree",
      origin: "devtools-accessibility",
      status: "captured",
      format: "text",
    });
    expect(cons?.textArtifacts?.[0]).toMatchObject({
      kind: "log",
      origin: "devtools-console",
      status: "captured",
      format: "json",
    });
    expect(lh?.textArtifacts?.[0]).toMatchObject({
      kind: "report",
      origin: "lighthouse",
      status: "captured",
      format: "html",
    });

    for (const rec of [snap!, cons!, lh!]) {
      const rel = rec.textArtifacts![0]!.path!;
      expect(rec.artifacts).toContain(rel);
      expect(rel).toMatch(/^logs\/.+\.txt$/);
      const body = fs.readFileSync(path.join(runDir, rel), "utf8");
      expect(body).not.toContain(SECRET);
      expect(body).toContain("[REDACTED]");
    }
    expect(() =>
      JSON.parse(fs.readFileSync(path.join(runDir, cons!.textArtifacts![0]!.path!), "utf8")),
    ).not.toThrow();
  });

  it("records unavailable with reason for failed, empty, or interrupted DevTools captures (#388)", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(call(1, "take_snapshot", {}));
    await evidence.afterResponse(
      response(1, { isError: true, content: [{ type: "text", text: `token=${SECRET}` }] }),
    );
    await evidence.beforeForward(call(2, "list_console_messages", {}));
    await evidence.afterResponse(response(2, { content: [] }));
    await evidence.beforeForward(call(3, "lighthouse_audit", {}));
    await evidence.flushPending("cancelled");

    const records = await actions();
    expect(records.map((r) => r.textArtifacts?.[0])).toMatchObject([
      {
        kind: "tree",
        origin: "devtools-accessibility",
        status: "unavailable",
        reason: "DevTools tool failed",
      },
      {
        kind: "log",
        origin: "devtools-console",
        status: "unavailable",
        reason: "DevTools response contained no capturable content",
      },
      {
        kind: "report",
        origin: "lighthouse",
        status: "unavailable",
        reason: "DevTools relay ended before the tool returned",
      },
    ]);
    expect(JSON.stringify(records)).not.toContain(SECRET);
  });

  it("redacts numeric and nested credentials in structured console output before writing (#388)", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(call(1, "list_console_messages", {}));
    await evidence.afterResponse(
      response(1, {
        content: [],
        structuredContent: {
          sessionCount: 3,
          consoleMessages: [
            {
              type: "log",
              args: [
                { otp: 482913, totp: 987654 },
                { password: { raw: "NESTED_PW_1", pin: 1357 } },
                { credentials: ["DEEP_SECRET_1", 2468] },
                { sessionId: 555111 },
              ],
            },
          ],
        },
      }),
    );

    const records = await actions();
    const [manifest] = await listRuns(projectDir);
    const runDir = path.join(projectDir, ".picklab", "runs", manifest!.runId);
    const cons = records.find((r) => r.tool === "chrome_devtools/list_console_messages");
    const rel = cons?.textArtifacts?.[0]?.path;
    expect(rel).toMatch(/^logs\/devtools-console-.+\.txt$/);
    const stored = fs.readFileSync(path.join(runDir, rel!), "utf8");
    for (const leaked of ["482913", "987654", "NESTED_PW_1", "1357", "DEEP_SECRET_1", "2468", "555111"]) {
      expect(stored).not.toContain(leaked);
    }
    expect(stored).toContain('"sessionCount": 3');
    expect(JSON.parse(stored)).toMatchObject({
      sessionCount: 3,
      consoleMessages: [
        {
          type: "log",
          args: [
            { otp: "[REDACTED]", totp: "[REDACTED]" },
            { password: "[REDACTED]" },
            { credentials: "[REDACTED]" },
            { sessionId: "[REDACTED]" },
          ],
        },
      ],
    });
  });

  it("redacts JSON-encoded object arguments in get_console_message responses (#388)", async () => {
    const evidence = await recorder();
    await evidence.beforeForward(call(1, "get_console_message", { msgid: 1 }));
    await evidence.afterResponse(
      response(1, {
        content: [
          {
            type: "text",
            text: 'ID: 1\nMessage: log> auth\n### Arguments\nArg #0: {"otp":482913,"password":{"raw":"NESTED_PW_2"},"sessionId":777222}',
          },
        ],
        structuredContent: {
          message: {
            msgid: 1,
            type: "log",
            message: "auth",
            args: [
              '{"otp":482913,"password":{"raw":"NESTED_PW_2"},"sessionId":777222,"sessionCount":2}',
            ],
          },
        },
      }),
    );
    await evidence.beforeForward(call(2, "get_console_message", { msgid: 2 }));
    await evidence.afterResponse(
      response(2, {
        content: [
          {
            type: "text",
            text: 'ID: 2\nMessage: log> auth\n### Arguments\nArg #0: {"otp":654321,"password":{"raw":"TEXT_NESTED_PW"},"sessionId":888333}',
          },
        ],
      }),
    );

    const records = await actions();
    const [manifest] = await listRuns(projectDir);
    const runDir = path.join(projectDir, ".picklab", "runs", manifest!.runId);
    const detailed = records.filter((r) => r.tool === "chrome_devtools/get_console_message");
    expect(detailed).toHaveLength(2);
    const structuredLog = fs.readFileSync(
      path.join(runDir, detailed[0]!.textArtifacts![0]!.path!),
      "utf8",
    );
    const textLog = fs.readFileSync(
      path.join(runDir, detailed[1]!.textArtifacts![0]!.path!),
      "utf8",
    );
    for (const leaked of ["482913", "NESTED_PW_2", "777222", "654321", "TEXT_NESTED_PW", "888333"]) {
      expect(structuredLog).not.toContain(leaked);
      expect(textLog).not.toContain(leaked);
    }
    expect(structuredLog).toContain('\\"sessionCount\\":2');
    expect(textLog).toContain('"otp":"[REDACTED]"');
  });

  it("redacts quoted JSON arguments, many non-JSON braces, deep nesting, and scan-budget overflow (#388)", async () => {
    const evidence = await recorder();
    const quotedJsonText =
      'ID: 3\n### Arguments\nArg #0: "{\\"otp\\":112233,\\"sessionId\\":445566}"';
    const manyBracesText =
      `${"{not json} ".repeat(80)}Arg #0: {"otp":223344,"sessionId":556677}`;
    let deeplyNested = JSON.stringify({ otp: 334455, sessionId: 667788 });
    for (let i = 0; i < 5; i += 1) deeplyNested = JSON.stringify(deeplyNested);
    const budgetOverflowText = `${"{".repeat(2500)}Arg #0: {"otp":445566,"sessionId":778899}`;
    const quoteBeforeObjectText =
      'Console says "payload: {"otp":998877,"sessionId":665544}';
    const quoteWithArrayBeforeObjectText =
      'Console says "payload: [] and {"otp":887766,"sessionId":554433}';
    const quotedPrefixEscapedJsonText =
      'ID: 9\n### Arguments\nArg #0: "payload: {\\"otp\\":776655,\\"sessionId\\":443322}"';
    const proseQuoteBeforeArgText =
      'Console said "a \\"b\\" before Arg #0: "payload: {\\"otp\\":665511,\\"sessionId\\":332211}"';
    const unicodeEscapedQuoteText =
      'Arg #0: "payload: {\\u0022otp\\u0022:554411,\\u0022sessionId\\u0022:221100}"';
    const sharedQuoteBothRedactedText =
      'Console said "a {\\"otp\\":119988} before Arg #0: "payload: {\\"otp\\":889911}"';
    const sharedQuoteWithSpaceText =
      'Console said "a {\\"otp\\":123123} before Arg #0: " payload: {\\"otp\\":456456}"';
    const truncatedRawJsonText =
      'Arg #0: {"otp":730991,"message":"[truncated]';
    const truncatedQuotedJsonText =
      'Arg #0: "{\\"otp\\":730992,\\"message\\":\\"[truncated]"';
    const truncatedUnclosedQuotedJsonText =
      'Arg #0: "{\\"otp\\":730993,\\"message\\":\\"[truncated]';
    const truncatedUnclosedUnicodeKeyText =
      'Arg #0: "{\\"\\\\u006ftp\\":730995,\\"message\\":\\"[truncated]';
    const truncatedEscapedWsText =
      'Arg #0: "{\\"otp\\"\\t:\\n730996\\r,\\"message\\":\\"[truncated]';
    const truncatedTwiceEncodedText =
      `Arg #0: ${JSON.stringify(JSON.stringify('{"otp"\t:\n730997\r,"message":"ok"}')).slice(0, -3)}`;
    const truncatedDanglingBackslashText =
      `Arg #0: ${JSON.stringify(JSON.stringify('{"otp"\t:\n730998\r,"message":"ok"}')).slice(0, -3)}\\\nArg #1: "ok"`;
    const truncatedInvalidEscapeText =
      `Arg #0: ${JSON.stringify(JSON.stringify('{"otp"\t:\n731234\r,"message":"ok"}')).slice(0, -3)}\\q\nArg #1: "ok"`;
    const thriceEncodedRaw = JSON.stringify(
      JSON.stringify(JSON.stringify('{"\\u006ftp":731235,"message":"ok"}')),
    );
    const thriceCut = thriceEncodedRaw.slice(
      0,
      thriceEncodedRaw.indexOf("731235") + "731235".length,
    );
    const truncatedThriceUnicodeKeyText = `Arg #0: ${thriceCut}\\q\nArg #1: "ok"`;
    const truncatedQuotedOtpValueText = 'Arg #0: {"otp":"731236\nArg #1: "ok"';
    const truncatedObjectOtpValueText = 'Arg #0: {"otp":{"code":731237\nArg #1: "ok"';
    const truncatedEscapedMultilineOtpText =
      'Arg #0: "{\\"otp\\":{\t\\"code\\":731238,\n\\"pin\\":731239\nArg #1: "ok"';

    await evidence.beforeForward(call(1, "get_console_message", { msgid: 3 }));
    await evidence.afterResponse(
      response(1, { content: [{ type: "text", text: quotedJsonText }] }),
    );
    await evidence.beforeForward(call(2, "get_console_message", { msgid: 4 }));
    await evidence.afterResponse(
      response(2, { content: [{ type: "text", text: manyBracesText }] }),
    );
    await evidence.beforeForward(call(3, "get_console_message", { msgid: 5 }));
    await evidence.afterResponse(
      response(3, {
        content: [],
        structuredContent: { message: { args: [deeplyNested] } },
      }),
    );
    await evidence.beforeForward(call(4, "get_console_message", { msgid: 6 }));
    await evidence.afterResponse(
      response(4, { content: [{ type: "text", text: budgetOverflowText }] }),
    );
    await evidence.beforeForward(call(5, "get_console_message", { msgid: 7 }));
    await evidence.afterResponse(
      response(5, { content: [{ type: "text", text: quoteBeforeObjectText }] }),
    );
    await evidence.beforeForward(call(6, "get_console_message", { msgid: 8 }));
    await evidence.afterResponse(
      response(6, { content: [{ type: "text", text: quoteWithArrayBeforeObjectText }] }),
    );
    await evidence.beforeForward(call(7, "get_console_message", { msgid: 9 }));
    await evidence.afterResponse(
      response(7, { content: [{ type: "text", text: quotedPrefixEscapedJsonText }] }),
    );
    await evidence.beforeForward(call(8, "get_console_message", { msgid: 10 }));
    await evidence.afterResponse(
      response(8, { content: [{ type: "text", text: proseQuoteBeforeArgText }] }),
    );
    await evidence.beforeForward(call(9, "get_console_message", { msgid: 11 }));
    await evidence.afterResponse(
      response(9, { content: [{ type: "text", text: unicodeEscapedQuoteText }] }),
    );
    await evidence.beforeForward(call(10, "get_console_message", { msgid: 12 }));
    await evidence.afterResponse(
      response(10, { content: [{ type: "text", text: sharedQuoteBothRedactedText }] }),
    );
    await evidence.beforeForward(call(11, "get_console_message", { msgid: 13 }));
    await evidence.afterResponse(
      response(11, { content: [{ type: "text", text: sharedQuoteWithSpaceText }] }),
    );
    await evidence.beforeForward(call(12, "get_console_message", { msgid: 14 }));
    await evidence.afterResponse(
      response(12, { content: [{ type: "text", text: truncatedRawJsonText }] }),
    );
    await evidence.beforeForward(call(13, "get_console_message", { msgid: 15 }));
    await evidence.afterResponse(
      response(13, { content: [{ type: "text", text: truncatedQuotedJsonText }] }),
    );
    await evidence.beforeForward(call(14, "get_console_message", { msgid: 16 }));
    await evidence.afterResponse(
      response(14, { content: [{ type: "text", text: truncatedUnclosedQuotedJsonText }] }),
    );
    await evidence.beforeForward(call(15, "get_console_message", { msgid: 17 }));
    await evidence.afterResponse(
      response(15, { content: [{ type: "text", text: truncatedUnclosedUnicodeKeyText }] }),
    );
    await evidence.beforeForward(call(16, "get_console_message", { msgid: 18 }));
    await evidence.afterResponse(
      response(16, { content: [{ type: "text", text: truncatedEscapedWsText }] }),
    );
    await evidence.beforeForward(call(17, "get_console_message", { msgid: 19 }));
    await evidence.afterResponse(
      response(17, { content: [{ type: "text", text: truncatedTwiceEncodedText }] }),
    );
    await evidence.beforeForward(call(18, "get_console_message", { msgid: 20 }));
    await evidence.afterResponse(
      response(18, { content: [{ type: "text", text: truncatedDanglingBackslashText }] }),
    );
    await evidence.beforeForward(call(19, "get_console_message", { msgid: 21 }));
    await evidence.afterResponse(
      response(19, { content: [{ type: "text", text: truncatedInvalidEscapeText }] }),
    );
    await evidence.beforeForward(call(20, "get_console_message", { msgid: 22 }));
    await evidence.afterResponse(
      response(20, { content: [{ type: "text", text: truncatedThriceUnicodeKeyText }] }),
    );
    await evidence.beforeForward(call(21, "get_console_message", { msgid: 23 }));
    await evidence.afterResponse(
      response(21, { content: [{ type: "text", text: truncatedQuotedOtpValueText }] }),
    );
    await evidence.beforeForward(call(22, "get_console_message", { msgid: 24 }));
    await evidence.afterResponse(
      response(22, { content: [{ type: "text", text: truncatedObjectOtpValueText }] }),
    );
    await evidence.beforeForward(call(23, "get_console_message", { msgid: 25 }));
    await evidence.afterResponse(
      response(23, { content: [{ type: "text", text: truncatedEscapedMultilineOtpText }] }),
    );

    const records = await actions();
    const [manifest] = await listRuns(projectDir);
    const runDir = path.join(projectDir, ".picklab", "runs", manifest!.runId);
    const detailed = records.filter((r) => r.tool === "chrome_devtools/get_console_message");
    expect(detailed).toHaveLength(23);
    const bodies = detailed.map((r) =>
      fs.readFileSync(path.join(runDir, r.textArtifacts![0]!.path!), "utf8"),
    );
    expect(bodies[19]).toContain('Arg #1: "ok"');
    expect(bodies[20]).toContain('Arg #1: "ok"');
    expect(bodies[21]).toContain('Arg #1: "ok"');
    expect(bodies[22]).toContain('Arg #1: "ok"');
    for (const leaked of [
      "112233", "445566", "223344", "556677", "334455", "667788", "778899",
      "998877", "665544", "887766", "554433", "776655", "443322",
      "665511", "332211", "554411", "221100", "119988", "889911", "123123", "456456",
      "730991", "730992", "730993", "730995", "730996", "730997", "730998", "731234",
      "731235", "731236", "731237", "731238", "731239",
    ]) {
      for (const body of bodies) {
        expect(body).not.toContain(leaked);
      }
    }
    for (const body of bodies) {
      expect(body).toContain("[REDACTED]");
    }
  });

  it("removes captured log artifacts and records metadata-only unavailable on cap (#388)", async () => {
    const evidence = await createDevtoolsEvidenceRecorder({
      projectDir,
      sessionId: "browser-text-cap",
      maxBytes: 120,
    });
    expect(evidence).toBeDefined();
    await evidence!.beforeForward(call(1, "click", { uid: "1_1" }));
    await evidence!.afterResponse(response(1, { content: [] }));
    await evidence!.beforeForward(call(2, "take_snapshot", {}));
    await evidence!.afterResponse(
      response(2, { content: [{ type: "text", text: 'RootWebArea "Capped"' }] }),
    );

    const [manifest] = await listRuns(projectDir);
    const logs = await fs.promises.readdir(
      path.join(projectDir, ".picklab", "runs", manifest!.runId, "logs"),
    );
    expect(logs).toEqual([]);
    const records = await actions();
    const snap = records.find((r) => r.tool === "chrome_devtools/take_snapshot");
    expect(snap).toBeDefined();
    expect(snap?.artifacts).toBeUndefined();
    expect(snap?.textArtifacts).toMatchObject([
      {
        kind: "tree",
        origin: "devtools-accessibility",
        status: "unavailable",
        reason: "Evidence run cap reached",
      },
    ]);
  });
});
