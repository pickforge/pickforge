import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  appendAction,
  beginEvidenceRun,
  isEvidenceEnabled,
  isSecretKey,
  loadConfig,
  redactSecrets,
  sanitizeActionTarget,
  sanitizeErrorText,
  sanitizeNetworkFailure,
  sanitizeTypedValue,
  saveTextEvidenceArtifact,
  unavailableTextArtifact,
  type EvidenceAction,
  type EvidenceTextArtifactOrigin,
  type EvidenceTextArtifactRecord,
  type AppendOutcome,
  type EnvLike,
  type RunHandle,
} from "@pickforge/lab-core";
import type { JsonRpcHook, JsonRpcMessage } from "./ndjson.js";

const MAX_PENDING_ACTIONS = 1_024;
const MAX_DIAGNOSTICS_PER_RESPONSE = 100;
const MAX_INLINE_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SUPPORTED_TOOL_NAMES: Readonly<Record<string, true>> = {
  click: true,
  click_at: true,
  close_heapsnapshot: true,
  drag: true,
  close_page: true,
  compare_heapsnapshots: true,
  evaluate: true,
  emulate: true,
  evaluate_script: true,
  execute_3p_developer_tool: true,
  execute_webmcp_tool: true,
  fill: true,
  fill_form: true,
  get_console_message: true,
  get_heapsnapshot_class_nodes: true,
  get_heapsnapshot_details: true,
  get_heapsnapshot_dominators: true,
  get_heapsnapshot_duplicate_strings: true,
  get_heapsnapshot_edges: true,
  get_heapsnapshot_retainers: true,
  get_heapsnapshot_retaining_paths: true,
  get_heapsnapshot_summary: true,
  get_network_request: true,
  get_tab_id: true,
  handle_dialog: true,
  hover: true,
  install_extension: true,
  lighthouse_audit: true,
  list_3p_developer_tools: true,
  list_console_messages: true,
  list_extensions: true,
  list_network_requests: true,
  list_pages: true,
  list_webmcp_tools: true,
  navigate_page: true,
  new_page: true,
  performance_analyze_insight: true,
  performance_start_trace: true,
  performance_stop_trace: true,
  press_key: true,
  reload_extension: true,
  resize_page: true,
  screencast_start: true,
  screencast_stop: true,
  navigate: true,
  select_page: true,
  take_heapsnapshot: true,
  take_screenshot: true,
  take_snapshot: true,
  trigger_extension_action: true,
  type_text: true,
  uninstall_extension: true,
  upload_file: true,
  wait_for: true,
  screenshot: true,
};
const NAVIGATION_TYPES: Readonly<Record<string, true>> = {
  url: true,
  back: true,
  forward: true,
  reload: true,
};
const UID_PATTERN = /^\d+_\d+$/;
const TYPED_ARGUMENT_KEYS: Readonly<Record<string, string>> = {
  fill: "value",
  type_text: "text",
  press_key: "key",
  handle_dialog: "promptText",
  evaluate_script: "function",
};
const TEXT_ARTIFACT_ORIGINS: Readonly<Record<string, EvidenceTextArtifactOrigin>> = {
  "chrome_devtools/take_snapshot": "devtools-accessibility",
  "chrome_devtools/list_console_messages": "devtools-console",
  "chrome_devtools/get_console_message": "devtools-console",
  "chrome_devtools/lighthouse_audit": "lighthouse",
};

interface PendingAction {
  actionId: string;
  startedAt: Date;
  tool: string;
  target?: Record<string, unknown>;
}

export interface DevtoolsEvidenceRecorder {
  beforeForward: JsonRpcHook;
  afterResponse: JsonRpcHook;
  flushPending(status?: EvidenceAction["status"]): Promise<void>;
}

export interface CreateDevtoolsEvidenceRecorderOptions {
  projectDir: string;
  sessionId: string;
  env?: EnvLike;
  reportFailure?: (detail: string) => void;
  /** Injectable evidence cap for deterministic boundary tests. */
  maxBytes?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestId(message: JsonRpcMessage): string | number | undefined {
  return typeof message.id === "string" || typeof message.id === "number"
    ? message.id
    : undefined;
}

function toolCall(message: JsonRpcMessage): {
  id: string | number;
  name: string;
  args: Record<string, unknown>;
} | undefined {
  if (message.method !== "tools/call") return undefined;
  const id = requestId(message);
  if (id === undefined || !isObject(message.params)) return undefined;
  const name = message.params.name;
  if (typeof name !== "string" || !isObject(message.params.arguments)) {
    return undefined;
  }
  return { id, name, args: message.params.arguments };
}

function persistedToolName(name: string): string {
  return SUPPORTED_TOOL_NAMES[name] === true
    ? `chrome_devtools/${name}`
    : "chrome_devtools/unknown";
}

function typedMetadata(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const key = TYPED_ARGUMENT_KEYS[name];
  if (key !== undefined && typeof args[key] === "string") {
    return { ...sanitizeTypedValue(args[key], "other") };
  }
  if (name !== "fill_form" || !Array.isArray(args.elements)) return undefined;
  let length = 0;
  let fieldCount = 0;
  for (const element of args.elements) {
    if (!isObject(element) || typeof element.value !== "string") continue;
    length += element.value.length;
    fieldCount += 1;
  }
  return fieldCount === 0
    ? undefined
    : { length, inputType: "other", fieldCount };
}

function actionTarget(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const raw: Record<string, unknown> = {};
  if (typeof args.url === "string") raw.url = args.url;
  if (typeof args.uid === "string" && UID_PATTERN.test(args.uid)) {
    raw.selector = args.uid;
  }
  if (typeof args.x === "number") raw.x = args.x;
  if (typeof args.y === "number") raw.y = args.y;
  if (
    name === "navigate_page" &&
    typeof args.type === "string" &&
    NAVIGATION_TYPES[args.type] === true
  ) {
    raw.name = args.type;
  }
  const target: Record<string, unknown> = { ...sanitizeActionTarget(raw) };
  const typed = typedMetadata(name, args);
  if (typed !== undefined) Object.assign(target, typed);
  return Object.keys(target).length === 0 ? undefined : target;
}

function responseError(message: JsonRpcMessage): string | undefined {
  return Object.prototype.hasOwnProperty.call(message, "error") ||
    (isObject(message.result) && message.result.isError === true)
    ? "DevTools tool failed"
    : undefined;
}

function structuredContent(message: JsonRpcMessage): Record<string, unknown> | undefined {
  return isObject(message.result) && isObject(message.result.structuredContent)
    ? message.result.structuredContent
    : undefined;
}

function numericNetworkStatus(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d{3}$/.test(value)) return Number(value);
  return undefined;
}

function networkError(
  rawStatus: unknown,
  numericStatus: number | undefined,
): string | undefined {
  if (
    typeof rawStatus !== "string" ||
    numericStatus !== undefined ||
    rawStatus === "pending"
  ) {
    return undefined;
  }
  return /^net::[A-Z0-9_]+$/.test(rawStatus)
    ? rawStatus
    : "Network request failed";
}

function networkDiagnostic(
  request: Record<string, unknown>,
  sessionId: string,
  startedAt: string,
): EvidenceAction | undefined {
  const status = numericNetworkStatus(request.status);
  const error = networkError(request.status, status);
  if ((status === undefined || status < 400) && error === undefined) {
    return undefined;
  }
  return {
    actionId: crypto.randomUUID(),
    source: "devtools",
    tool: "network_failure",
    sessionId,
    startedAt,
    status: "error",
    target: {
      ...sanitizeNetworkFailure({
        method: typeof request.method === "string" ? request.method : undefined,
        url: typeof request.url === "string" ? request.url : undefined,
        status,
        resourceType:
          typeof request.resourceType === "string"
            ? request.resourceType
            : undefined,
        durationMs:
          typeof request.durationMs === "number"
            ? request.durationMs
            : undefined,
        error,
      }),
    },
  };
}

function addNetworkDiagnostics(
  actions: EvidenceAction[],
  requests: unknown,
  sessionId: string,
  startedAt: string,
): void {
  if (!Array.isArray(requests)) return;
  for (const request of requests) {
    if (actions.length >= MAX_DIAGNOSTICS_PER_RESPONSE) return;
    if (!isObject(request)) continue;
    const action = networkDiagnostic(request, sessionId, startedAt);
    if (action !== undefined) actions.push(action);
  }
}

function consoleDiagnostic(
  message: unknown,
  sessionId: string,
  startedAt: string,
): EvidenceAction | undefined {
  if (
    !isObject(message) ||
    (message.type !== "error" && message.type !== "warning")
  ) {
    return undefined;
  }
  return {
    actionId: crypto.randomUUID(),
    source: "devtools",
    tool: "console_message",
    sessionId,
    startedAt,
    status: "error",
    target: { role: message.type },
    error: `Console ${message.type}`,
  };
}

function addConsoleDiagnostics(
  actions: EvidenceAction[],
  messages: unknown,
  sessionId: string,
  startedAt: string,
): void {
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    if (actions.length >= MAX_DIAGNOSTICS_PER_RESPONSE) return;
    const action = consoleDiagnostic(message, sessionId, startedAt);
    if (action !== undefined) actions.push(action);
  }
}

function diagnosticActions(
  message: JsonRpcMessage,
  sessionId: string,
  startedAt: string,
): EvidenceAction[] {
  const structured = structuredContent(message);
  if (structured === undefined) return [];
  const actions: EvidenceAction[] = [];
  addNetworkDiagnostics(actions, structured.networkRequests, sessionId, startedAt);
  addConsoleDiagnostics(actions, structured.consoleMessages, sessionId, startedAt);
  return actions;
}

async function captureInlinePng(
  message: JsonRpcMessage,
  run: RunHandle,
  actionId: string,
): Promise<string | undefined> {
  if (!isObject(message.result) || !Array.isArray(message.result.content)) {
    return undefined;
  }
  const image = message.result.content.find(
    (entry) =>
      isObject(entry) &&
      entry.type === "image" &&
      entry.mimeType === "image/png" &&
      typeof entry.data === "string",
  );
  if (!isObject(image) || typeof image.data !== "string") return undefined;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) return undefined;
  const estimatedBytes = Math.floor((image.data.length * 3) / 4);
  if (estimatedBytes > MAX_INLINE_SCREENSHOT_BYTES) return undefined;
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.length < PNG_MAGIC.length || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    return undefined;
  }
  const filename = `devtools-${actionId}.png`;
  await run.captureArtifact("screenshots", filename, async (outPath) => {
    await fs.promises.writeFile(outPath, bytes, { flag: "wx", mode: 0o600 });
  });
  return path.join("screenshots", filename);
}

function removeCapturedArtifact(
  run: RunHandle,
  artifact: string,
): Promise<boolean> {
  const subdir = artifact.startsWith("logs/") ? "logs" : "screenshots";
  return run.removeArtifact(subdir, path.basename(artifact));
}

function extractTextBlocks(message: JsonRpcMessage): string {
  if (!isObject(message.result) || !Array.isArray(message.result.content)) {
    return "";
  }
  const parts: string[] = [];
  for (const entry of message.result.content) {
    if (isObject(entry) && entry.type === "text" && typeof entry.text === "string") {
      parts.push(entry.text);
    }
  }
  return parts.join("\n");
}

const SESSION_SECRET_KEY_RE =
  /sess(?:ion)?[-_]?id(?![a-z0-9])|session(?![a-z0-9_-])/i;
const MAX_EMBEDDED_JSON_DEPTH = 4;
const MAX_EMBEDDED_JSON_SCAN_STEPS = 2_000_000;

interface ScanBudget {
  remaining: number;
}

function isStructuredSecretKey(key: string): boolean {
  return isSecretKey(key) || SESSION_SECRET_KEY_RE.test(key);
}

function skipJsonString(
  text: string,
  start: number,
  budget: ScanBudget,
): number {
  let i = start + 1;
  while (i < text.length) {
    budget.remaining -= 1;
    if (budget.remaining < 0) return -1;
    const ch = text[i]!;
    if (ch === "\\") {
      if (i + 1 >= text.length || text.charCodeAt(i + 1) < 0x20) return -1;
      i += 2;
      continue;
    }
    if (ch === '"') return i;
    if (ch.charCodeAt(0) < 0x20) return -1;
    i += 1;
  }
  return -1;
}

const JSON_CLOSER: Readonly<Record<string, string>> = { "{": "}", "[": "]" };

function stepBalancedDelimiter(
  stack: string[],
  ch: string,
): "continue" | "done" | "mismatch" {
  const closer = JSON_CLOSER[ch];
  if (closer !== undefined) {
    stack.push(closer);
    return "continue";
  }
  if (ch !== "}" && ch !== "]") return "continue";
  if (stack.pop() !== ch) return "mismatch";
  return stack.length === 0 ? "done" : "continue";
}

function findBalancedJsonEnd(
  text: string,
  start: number,
  budget: ScanBudget,
): number {
  const stack: string[] = [];
  for (let i = start; i < text.length; i += 1) {
    if (--budget.remaining < 0) return -1;
    const ch = text[i]!;
    if (ch === '"') {
      i = skipJsonString(text, i, budget);
      if (i < 0) return -1;
      continue;
    }
    const step = stepBalancedDelimiter(stack, ch);
    if (step === "done") return i;
    if (step === "mismatch") return -1;
  }
  return -1;
}

function tryRedactJsonSlice(slice: string, depth: number): string | undefined {
  try {
    const parsed: unknown = JSON.parse(slice);
    if (parsed !== null && typeof parsed === "object") {
      return JSON.stringify(redactStructuredValue(parsed, new Set(), depth + 1));
    }
    if (typeof parsed === "string") {
      return JSON.stringify(redactStructuredString(parsed, depth + 1));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function redactRawJsonContainers(
  value: string,
  depth: number,
  budget: ScanBudget,
): string {
  if (!value.includes("{") && !value.includes("[")) return value;
  let out = "";
  let cursor = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = findBalancedJsonEnd(value, i, budget);
    if (budget.remaining < 0) return `${out}${value.slice(cursor, i)}[REDACTED]`;
    const replaced =
      end < 0 ? undefined : tryRedactJsonSlice(value.slice(i, end + 1), depth);
    if (replaced === undefined) continue;
    out += value.slice(cursor, i) + replaced;
    cursor = end + 1;
    i = end;
  }
  return cursor === 0 ? value : out + value.slice(cursor);
}

const ESCAPED_QUOTE_RE = /\\(?:"|u0022)/i;

const SIMPLE_JSON_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

function decodeEscapeAt(inner: string, i: number): { ch: string; step: number } {
  const next = inner[i + 1];
  if (next === undefined) return { ch: "", step: 1 };
  if (next === "u") {
    const hex = inner.slice(i + 2, i + 6);
    if (/^[0-9a-f]{4}$/i.test(hex)) {
      return { ch: String.fromCharCode(Number.parseInt(hex, 16)), step: 6 };
    }
    return { ch: "", step: 2 };
  }
  const simple = SIMPLE_JSON_ESCAPES[next];
  return simple !== undefined ? { ch: simple, step: 2 } : { ch: next, step: 2 };
}

function unescapeJsonStringBestEffort(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; ) {
    if (inner[i] !== "\\") {
      out += inner[i]!;
      i += 1;
      continue;
    }
    const decoded = decodeEscapeAt(inner, i);
    out += decoded.ch;
    i += decoded.step;
  }
  return out;
}

function tryRedactQuotedCandidate(
  value: string,
  start: number,
  end: number,
  depth: number,
): string | undefined {
  const slice = value.slice(start, end + 1);
  if (!ESCAPED_QUOTE_RE.test(slice)) return undefined;
  const strict = tryRedactJsonSlice(slice, depth);
  if (strict !== undefined) return strict === slice ? undefined : strict;
  const decoded = unescapeJsonStringBestEffort(slice.slice(1, -1));
  const redacted = redactStructuredString(decoded, depth + 1);
  return redacted === decoded ? undefined : JSON.stringify(redacted);
}

const INCOMPLETE_UNICODE_TAIL_RE = /\\u[0-9a-f]{0,3}$/i;
const CONSOLE_ARG_BREAK_RE = /^\r?\nArg #\d+:/;

function isConsoleArgLineBreak(text: string, pos: number): boolean {
  const ch = text[pos];
  if (ch !== "\n" && ch !== "\r") return false;
  return CONSOLE_ARG_BREAK_RE.test(text.slice(pos, pos + 20));
}

function findNextConsoleArgOrEnd(
  text: string,
  start: number,
  budget: ScanBudget,
): number {
  for (let i = start; i < text.length; i += 1) {
    if (--budget.remaining < 0) return -1;
    if (isConsoleArgLineBreak(text, i)) return i;
  }
  return text.length;
}

function trimIncompleteJsonEscape(raw: string): string {
  let end = raw.length;
  let slashes = 0;
  while (end - 1 - slashes > 0 && raw[end - 1 - slashes] === "\\") {
    slashes += 1;
  }
  if (slashes % 2 === 1) end -= 1;
  const candidate = raw.slice(0, end);
  const uni = INCOMPLETE_UNICODE_TAIL_RE.exec(candidate);
  if (uni === null) return candidate;
  let uniSlashes = 0;
  while (
    uni.index - 1 - uniSlashes > 0 &&
    candidate[uni.index - 1 - uniSlashes] === "\\"
  ) {
    uniSlashes += 1;
  }
  return uniSlashes % 2 === 0 ? candidate.slice(0, uni.index) : candidate;
}

function tryRedactTruncatedQuotedString(
  value: string,
  start: number,
  depth: number,
  budget: ScanBudget,
): { replaced: string; limit: number } | undefined {
  const limit = findNextConsoleArgOrEnd(value, start + 1, budget);
  if (limit < 0) return undefined;
  const raw = value.slice(start, limit);
  if (!ESCAPED_QUOTE_RE.test(raw)) return undefined;
  const repaired = trimIncompleteJsonEscape(raw);
  const decoded =
    decodeJsonKey(`${repaired}"`) ?? unescapeJsonStringBestEffort(repaired.slice(1));
  const redacted = redactStructuredString(decoded, depth + 1);
  if (redacted === decoded) return undefined;
  return { replaced: JSON.stringify(redacted).slice(0, -1), limit };
}

interface QuotedReplacement {
  replaced: string;
  nextCursor: number;
}

function matchQuotedReplacement(
  value: string,
  pos: number,
  depth: number,
  budget: ScanBudget,
): QuotedReplacement | undefined {
  if (value[pos] !== '"') return undefined;
  const end = skipJsonString(value, pos, budget);
  if (budget.remaining < 0) return undefined;
  if (end < 0) {
    const truncated = tryRedactTruncatedQuotedString(value, pos, depth, budget);
    return truncated === undefined
      ? undefined
      : { replaced: truncated.replaced, nextCursor: truncated.limit };
  }
  const replaced = tryRedactQuotedCandidate(value, pos, end, depth);
  // Leave the closing quote at `end` for the next iteration so a prose quote
  // cannot consume the opening quote of a following argument (even with space).
  return replaced === undefined
    ? undefined
    : { replaced: replaced.slice(0, -1), nextCursor: end };
}

function redactQuotedJsonStrings(
  value: string,
  depth: number,
  budget: ScanBudget,
): string {
  if (!ESCAPED_QUOTE_RE.test(value)) return value;
  let out = "";
  let cursor = 0;
  for (let i = 0; i < value.length; i += 1) {
    const match = matchQuotedReplacement(value, i, depth, budget);
    if (budget.remaining < 0) return `${out}${value.slice(cursor, i)}[REDACTED]`;
    if (match === undefined) continue;
    out += value.slice(cursor, i) + match.replaced;
    cursor = match.nextCursor;
    i = match.nextCursor - 1;
  }
  return cursor === 0 ? value : out + value.slice(cursor);
}

const ESCAPED_JSON_WS_RE = /^(?:[ \t\r\n]|\\[tnr]|\\u00(?:09|0a|0d|20))/i;

function skipAsciiWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return i;
}

function skipEscapedJsonWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const match = ESCAPED_JSON_WS_RE.exec(text.slice(i, i + 6));
    if (match === null) break;
    i += match[0].length;
  }
  return i;
}

function scanPrimitiveEnd(text: string, start: number, escaped: boolean): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "," || ch === "}" || ch === "]" || /\s/.test(ch)) break;
    if (escaped && (ch === '"' || ESCAPED_JSON_WS_RE.test(text.slice(i, i + 6)))) {
      break;
    }
    i += 1;
  }
  return i;
}

function scanRawJsonValueEnd(
  text: string,
  start: number,
  budget: ScanBudget,
): number {
  const ch = text[start];
  if (ch === '"') {
    const end = skipJsonString(text, start, budget);
    if (budget.remaining < 0) return -1;
    return end < 0 ? findNextConsoleArgOrEnd(text, start + 1, budget) : end + 1;
  }
  if (ch === "{" || ch === "[") {
    const end = findBalancedJsonEnd(text, start, budget);
    if (budget.remaining < 0) return -1;
    return end < 0 ? findNextConsoleArgOrEnd(text, start + 1, budget) : end + 1;
  }
  return scanPrimitiveEnd(text, start, false);
}

function decodeJsonKey(slice: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(slice);
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

interface ValueSpan {
  start: number;
  end: number;
}

function matchRawSecretValueSpan(
  value: string,
  pos: number,
  budget: ScanBudget,
): ValueSpan | undefined {
  if (value[pos] !== '"') return undefined;
  const keyEnd = skipJsonString(value, pos, budget);
  if (keyEnd < 0) return undefined;
  const colon = skipAsciiWhitespace(value, keyEnd + 1);
  if (value[colon] !== ":") return undefined;
  const key = decodeJsonKey(value.slice(pos, keyEnd + 1));
  if (key === undefined || !isStructuredSecretKey(key)) return undefined;
  const valStart = skipAsciiWhitespace(value, colon + 1);
  if (valStart >= value.length) return undefined;
  const valEnd = scanRawJsonValueEnd(value, valStart, budget);
  return valEnd > valStart ? { start: valStart, end: valEnd } : undefined;
}

function redactTruncatedRawJsonSecrets(
  value: string,
  budget: ScanBudget,
): string {
  if (!value.includes(":") || !value.includes('"')) return value;
  let out = "";
  let cursor = 0;
  for (let i = 0; i < value.length; i += 1) {
    const span = matchRawSecretValueSpan(value, i, budget);
    if (budget.remaining < 0) return `${out}${value.slice(cursor, i)}[REDACTED]`;
    if (span === undefined) continue;
    out += `${value.slice(cursor, span.start)}"[REDACTED]"`;
    cursor = span.end;
    i = span.end - 1;
  }
  return cursor === 0 ? value : out + value.slice(cursor);
}

function escapedQuoteLen(text: string, pos: number): number {
  if (text.startsWith('\\"', pos)) return 2;
  if (text.slice(pos, pos + 6).toLowerCase() === "\\u0022") return 6;
  return 0;
}

function countPrecedingBackslashes(
  text: string,
  pos: number,
  budget: ScanBudget,
): number {
  let count = 0;
  while (pos - 1 - count >= 0 && text[pos - 1 - count] === "\\") {
    if (--budget.remaining < 0) return -1;
    count += 1;
  }
  return count;
}

function escapedStringCloseAt(
  text: string,
  pos: number,
  budget: ScanBudget,
): number | undefined {
  if (text[pos] === '"') {
    const slashes = countPrecedingBackslashes(text, pos, budget);
    if (slashes < 0) return -1;
    if (slashes % 2 === 0) return pos;
    return slashes % 4 === 1 ? pos + 1 : undefined;
  }
  if (text.slice(pos, pos + 6).toLowerCase() !== "\\u0022") return undefined;
  const slashes = countPrecedingBackslashes(text, pos, budget);
  if (slashes < 0) return -1;
  return slashes % 2 === 0 ? pos + 6 : undefined;
}

function skipEscapedJsonString(
  text: string,
  start: number,
  openLen: number,
  budget: ScanBudget,
): number {
  for (let i = start + openLen; i < text.length; i += 1) {
    if (--budget.remaining < 0) return -1;
    if (isConsoleArgLineBreak(text, i)) return i;
    const closed = escapedStringCloseAt(text, i, budget);
    if (closed !== undefined) return closed;
  }
  return text.length;
}

function unescapedQuoteTokenLen(
  text: string,
  pos: number,
  budget: ScanBudget,
): number {
  const len = escapedQuoteLen(text, pos);
  if (len === 0) return 0;
  const slashes = countPrecedingBackslashes(text, pos, budget);
  if (slashes < 0) return -1;
  return slashes % 2 === 0 ? len : 0;
}

function skipEscapedContainerString(
  text: string,
  pos: number,
  budget: ScanBudget,
): number | undefined {
  const qLen = unescapedQuoteTokenLen(text, pos, budget);
  if (qLen < 0) return -1;
  if (qLen === 0) return undefined;
  return skipEscapedJsonString(text, pos, qLen, budget);
}

function stepEscapedContainerChar(
  text: string,
  pos: number,
  stack: string[],
  budget: ScanBudget,
): number | undefined {
  if (text[pos] === '"' || isConsoleArgLineBreak(text, pos)) return pos;
  const step = stepBalancedDelimiter(stack, text[pos]!);
  if (step === "done") return pos + 1;
  return step === "mismatch"
    ? findNextConsoleArgOrEnd(text, pos, budget)
    : undefined;
}

function scanEscapedContainerEnd(
  text: string,
  start: number,
  budget: ScanBudget,
): number {
  const stack: string[] = [];
  for (let i = start; i < text.length; i += 1) {
    if (--budget.remaining < 0) return -1;
    const skipped = skipEscapedContainerString(text, i, budget);
    if (skipped !== undefined) {
      if (skipped < 0) return -1;
      i = skipped - 1;
      continue;
    }
    const done = stepEscapedContainerChar(text, i, stack, budget);
    if (done !== undefined) return done;
  }
  return text.length;
}

function scanEscapedJsonValueEnd(
  text: string,
  start: number,
  budget: ScanBudget,
): number {
  const qLen = escapedQuoteLen(text, start);
  if (qLen > 0) return skipEscapedJsonString(text, start, qLen, budget);
  const ch = text[start];
  if (ch === "{" || ch === "[") {
    return scanEscapedContainerEnd(text, start, budget);
  }
  return scanPrimitiveEnd(text, start, true);
}

function decodeEscapedJsonKey(raw: string): string | undefined {
  const outer = decodeJsonKey(`"${raw}"`);
  if (outer === undefined) return undefined;
  return decodeJsonKey(`"${outer}"`) ?? outer;
}

function matchEscapedJsonKey(
  value: string,
  pos: number,
  budget: ScanBudget,
): { key: string; keyEnd: number } | undefined {
  const openLen = unescapedQuoteTokenLen(value, pos, budget);
  if (openLen <= 0) return undefined;
  const end = skipEscapedJsonString(value, pos, openLen, budget);
  if (end < 0 || end <= pos + openLen) return undefined;
  const closeLen = value.endsWith('\\"', end)
    ? 2
    : value.slice(end - 6, end).toLowerCase() === "\\u0022"
      ? 6
      : 0;
  if (closeLen === 0) return undefined;
  const key = decodeEscapedJsonKey(value.slice(pos + openLen, end - closeLen));
  return key === undefined ? undefined : { key, keyEnd: end };
}

function matchEscapedSecretValueSpan(
  value: string,
  pos: number,
  budget: ScanBudget,
): ValueSpan | undefined {
  const matched = matchEscapedJsonKey(value, pos, budget);
  if (matched === undefined || !isStructuredSecretKey(matched.key)) {
    return undefined;
  }
  const colon = skipEscapedJsonWhitespace(value, matched.keyEnd);
  if (value[colon] !== ":") return undefined;
  const valStart = skipEscapedJsonWhitespace(value, colon + 1);
  if (valStart >= value.length) return undefined;
  const valEnd = scanEscapedJsonValueEnd(value, valStart, budget);
  return valEnd > valStart ? { start: valStart, end: valEnd } : undefined;
}

function redactTruncatedEscapedJsonSecrets(
  value: string,
  budget: ScanBudget,
): string {
  if (!value.includes(":") || !ESCAPED_QUOTE_RE.test(value)) return value;
  let out = "";
  let cursor = 0;
  for (let i = 0; i < value.length; i += 1) {
    const span = matchEscapedSecretValueSpan(value, i, budget);
    if (budget.remaining < 0) return `${out}${value.slice(cursor, i)}[REDACTED]`;
    if (span === undefined) continue;
    out += `${value.slice(cursor, span.start)}\\"[REDACTED]\\"`;
    cursor = span.end;
    i = span.end - 1;
  }
  return cursor === 0 ? value : out + value.slice(cursor);
}

function redactStructuredString(value: string, depth = 0): string {
  if (depth >= MAX_EMBEDDED_JSON_DEPTH) return "[REDACTED]";
  const trimmed = value.trim();
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith('"')
  ) {
    const whole = tryRedactJsonSlice(trimmed, depth);
    if (whole !== undefined) return redactSecrets(whole);
  }
  const budget: ScanBudget = { remaining: MAX_EMBEDDED_JSON_SCAN_STEPS };
  const afterRaw = redactRawJsonContainers(value, depth, budget);
  const afterTruncatedRaw = redactTruncatedRawJsonSecrets(afterRaw, budget);
  const afterQuoted = redactQuotedJsonStrings(afterTruncatedRaw, depth, budget);
  const afterTruncatedEscaped = redactTruncatedEscapedJsonSecrets(
    afterQuoted,
    budget,
  );
  return redactSecrets(afterTruncatedEscaped);
}

function redactStructuredValue(
  value: unknown,
  seen: Set<object> = new Set(),
  depth = 0,
): unknown {
  if (typeof value === "string") return redactStructuredString(value, depth);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactStructuredValue(item, seen, depth));
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = isStructuredSecretKey(key)
        ? "[REDACTED]"
        : redactStructuredValue(entry, seen, depth);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

function extractDevtoolsTextPayload(
  message: JsonRpcMessage,
  origin: EvidenceTextArtifactOrigin,
): string | undefined {
  const structured = structuredContent(message);
  const text = extractTextBlocks(message);
  if (origin === "devtools-console" && structured !== undefined) {
    return JSON.stringify(redactStructuredValue(structured), null, 2);
  }
  if (text.trim().length > 0) {
    return origin === "devtools-console" ? redactStructuredString(text) : text;
  }
  if (structured !== undefined) {
    return JSON.stringify(redactStructuredValue(structured), null, 2);
  }
  return undefined;
}

interface RecorderContext {
  opts: CreateDevtoolsEvidenceRecorderOptions;
  run: RunHandle;
  pending: Map<string | number, PendingAction>;
}

function reportRecorderFailure(ctx: RecorderContext, error: unknown): void {
  const detail = sanitizeErrorText(
    error instanceof Error ? error.message : String(error),
  );
  try {
    ctx.opts.reportFailure?.(detail);
  } catch {
    // Evidence diagnostics must never break the relay.
  }
}

async function appendRecorderAction(
  ctx: RecorderContext,
  action: EvidenceAction,
): Promise<AppendOutcome | undefined> {
  try {
    return (
      await appendAction(ctx.run, action, { maxBytes: ctx.opts.maxBytes })
    ).outcome;
  } catch (error) {
    reportRecorderFailure(ctx, error);
    return undefined;
  }
}

function pendingAction(call: NonNullable<ReturnType<typeof toolCall>>): PendingAction {
  return {
    actionId: crypto.randomUUID(),
    startedAt: new Date(),
    tool: persistedToolName(call.name),
    target: actionTarget(call.name, call.args),
  };
}

async function beforeForward(
  ctx: RecorderContext,
  message: JsonRpcMessage,
): Promise<void> {
  try {
    const call = toolCall(message);
    if (call === undefined || ctx.pending.size >= MAX_PENDING_ACTIONS) return;
    ctx.pending.set(call.id, pendingAction(call));
  } catch (error) {
    reportRecorderFailure(ctx, error);
  }
}

function takePendingAction(
  ctx: RecorderContext,
  message: JsonRpcMessage,
): PendingAction | undefined {
  const id = requestId(message);
  if (id === undefined) return undefined;
  const action = ctx.pending.get(id);
  if (action !== undefined) ctx.pending.delete(id);
  return action;
}

function isScreenshotAction(action: PendingAction): boolean {
  return (
    action.tool === "chrome_devtools/take_screenshot" ||
    action.tool === "chrome_devtools/screenshot"
  );
}

async function responseArtifacts(
  ctx: RecorderContext,
  message: JsonRpcMessage,
  action: PendingAction,
  error: string | undefined,
): Promise<string[]> {
  if (!isScreenshotAction(action) || error !== undefined) return [];
  try {
    const screenshot = await captureInlinePng(
      message,
      ctx.run,
      action.actionId,
    );
    return screenshot === undefined ? [] : [screenshot];
  } catch (captureError) {
    reportRecorderFailure(ctx, captureError);
    return [];
  }
}

async function responseTextArtifacts(
  ctx: RecorderContext,
  message: JsonRpcMessage,
  action: PendingAction,
  error: string | undefined,
): Promise<{ paths: string[]; records: EvidenceTextArtifactRecord[] }> {
  const origin = TEXT_ARTIFACT_ORIGINS[action.tool];
  if (origin === undefined) return { paths: [], records: [] };
  if (error !== undefined) {
    return { paths: [], records: [unavailableTextArtifact(origin, error)] };
  }
  const payload = extractDevtoolsTextPayload(message, origin);
  if (payload === undefined) {
    return {
      paths: [],
      records: [
        unavailableTextArtifact(
          origin,
          "DevTools response contained no capturable content",
        ),
      ],
    };
  }
  const saved = await saveTextEvidenceArtifact(ctx.run, {
    actionId: action.actionId,
    origin,
    content: payload,
  });
  const paths =
    saved.record.status === "captured" && saved.record.path !== undefined
      ? [saved.record.path]
      : [];
  return { paths, records: [saved.record] };
}

function responseActionRecord(
  ctx: RecorderContext,
  action: PendingAction,
  artifacts: string[],
  textArtifacts: EvidenceTextArtifactRecord[],
  error: string | undefined,
): EvidenceAction {
  const record: EvidenceAction = {
    actionId: action.actionId,
    source: "devtools",
    tool: action.tool,
    sessionId: ctx.opts.sessionId,
    startedAt: action.startedAt.toISOString(),
    durationMs: Date.now() - action.startedAt.getTime(),
    status: error === undefined ? "ok" : "error",
  };
  if (action.target !== undefined) record.target = action.target;
  if (artifacts.length > 0) record.artifacts = artifacts;
  if (textArtifacts.length > 0) record.textArtifacts = textArtifacts;
  if (error !== undefined) record.error = error;
  return record;
}

async function removeRejectedArtifacts(
  ctx: RecorderContext,
  artifacts: string[],
  outcome: AppendOutcome | undefined,
): Promise<void> {
  if (outcome !== "capped" && outcome !== undefined) return;
  for (const artifact of artifacts) {
    await removeCapturedArtifact(ctx.run, artifact).catch((error) =>
      reportRecorderFailure(ctx, error),
    );
  }
}

async function appendResponseDiagnostics(
  ctx: RecorderContext,
  message: JsonRpcMessage,
): Promise<void> {
  const diagnostics = diagnosticActions(
    message,
    ctx.opts.sessionId,
    new Date().toISOString(),
  );
  for (const diagnostic of diagnostics) {
    await appendRecorderAction(ctx, diagnostic);
  }
}

async function recordResponse(
  ctx: RecorderContext,
  message: JsonRpcMessage,
  action: PendingAction,
): Promise<void> {
  const error = responseError(message);
  const screenshotArtifacts = await responseArtifacts(ctx, message, action, error);
  const textResult = await responseTextArtifacts(ctx, message, action, error);
  const artifacts = [...screenshotArtifacts, ...textResult.paths];
  const record = responseActionRecord(
    ctx,
    action,
    artifacts,
    textResult.records,
    error,
  );
  const outcome = await appendRecorderAction(ctx, record);
  await removeRejectedArtifacts(ctx, artifacts, outcome);
  if (outcome === "capped" && textResult.records.length > 0) {
    const cappedText = textResult.records.map((item) =>
      item.status === "unavailable"
        ? item
        : unavailableTextArtifact(
            item.origin,
            "Evidence run cap reached",
            item.capturedAt,
          ),
    );
    const metadataRecord = responseActionRecord(
      ctx,
      action,
      [],
      cappedText,
      error,
    );
    await appendRecorderAction(ctx, metadataRecord);
  }
  await appendResponseDiagnostics(ctx, message);
}

async function afterResponse(
  ctx: RecorderContext,
  message: JsonRpcMessage,
): Promise<void> {
  try {
    const action = takePendingAction(ctx, message);
    if (action === undefined) return;
    await recordResponse(ctx, message, action);
  } catch (error) {
    reportRecorderFailure(ctx, error);
  }
}

async function flushPending(
  ctx: RecorderContext,
  status: EvidenceAction["status"],
): Promise<void> {
  const unfinished = [...ctx.pending.values()];
  ctx.pending.clear();
  for (const action of unfinished) {
    const origin = TEXT_ARTIFACT_ORIGINS[action.tool];
    const reason = "DevTools relay ended before the tool returned";
    await appendRecorderAction(ctx, {
      actionId: action.actionId,
      source: "devtools",
      tool: action.tool,
      sessionId: ctx.opts.sessionId,
      startedAt: action.startedAt.toISOString(),
      durationMs: Date.now() - action.startedAt.getTime(),
      status,
      ...(action.target === undefined ? {} : { target: action.target }),
      ...(origin === undefined
        ? {}
        : { textArtifacts: [unavailableTextArtifact(origin, reason)] }),
      error: reason,
    });
  }
}

export async function createDevtoolsEvidenceRecorder(
  opts: CreateDevtoolsEvidenceRecorderOptions,
): Promise<DevtoolsEvidenceRecorder | undefined> {
  const config = await loadConfig(opts.projectDir, opts.env);
  if (!isEvidenceEnabled(config)) return undefined;
  const { run } = await beginEvidenceRun(
    opts.projectDir,
    opts.sessionId,
    { slug: "computer-use" },
    opts.env,
  );
  const ctx: RecorderContext = { opts, run, pending: new Map() };
  return {
    beforeForward: (message) => beforeForward(ctx, message),
    afterResponse: (message) => afterResponse(ctx, message),
    flushPending: (status = "cancelled") => flushPending(ctx, status),
  };
}
