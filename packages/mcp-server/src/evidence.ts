import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  appendAction,
  ObservationTimeoutError,
  beginEvidenceRun,
  isEvidenceEnabled,
  isEvidenceRun,
  loadConfig,
  sanitizeActionTarget,
  sanitizeErrorText,
  sanitizeTypedValue,
  unavailableTextArtifact,
  writeEvidenceReport,
  type EvidenceAction,
  type EvidenceCaptureLink,
  type EvidenceInputState,
  type EvidenceTextArtifactRecord,
  type RunHandle,
  type SanitizedTypedValue,
} from "@pickforge/lab-core";
import type { OwnedDisplayIdentity } from "@pickforge/lab-desktop-linux";
import type { ServerContext, ToolReport } from "./context.js";

/** Private record metadata. It is never copied into tool results. */
export interface EvidenceRecordMeta {
  inputState?: EvidenceInputState;
  /** Capture paths may be absolute; only confirmed artifacts are linked. */
  captures: EvidenceCaptureLink[];
  /** Captured or unavailable text artifacts (UI trees, logs, reports) (#388). */
  textArtifacts: EvidenceTextArtifactRecord[];
  /** Focused window rect learned during the operation; only the sanitized target keeps it. */
  focus?: { x: number; y: number; width: number; height: number };
}

export interface EvidenceOperationContext {
  actionId: string;
  run?: RunHandle;
  record: EvidenceRecordMeta;
}

export interface McpEvidenceOptions<T> {
  sessionId?: string;
  tool: string;
  target?: Record<string, unknown>;
  typedValue?: { value: string; inputType?: string };
  artifacts?: (result: T, run: RunHandle) => readonly string[];
  refreshReportAfterRecord?: boolean;
  /** Records inputState, starting at "not-attempted". */
  input?: boolean;
  /** Evidence-only owned display check, run before and after the operation. */
  ownedDisplay?: () => Promise<OwnedDisplayIdentity | undefined>;
  /** Opt-in: report dropped or unconfirmed attachments without losing input results. */
  onRecordingFailure?: (result: T, reason: "capped" | "unconfirmed") => T;
}

export function evidenceStatus(error: unknown): EvidenceAction["status"] {
  const name = error instanceof Error ? error.name.toLowerCase() : "";
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (name.includes("abort") || message.includes("cancel")) return "cancelled";
  if (name.includes("timeout") || message.includes("timed out")) return "timeout";
  return "error";
}

function reportEvidenceFailure(tool: string, error: unknown): void {
  const detail = sanitizeErrorText(
    error instanceof Error ? error.message : String(error),
  );
  process.stderr.write(`[pickforge-lab evidence] ${tool}: ${detail}\n`);
}

async function evidenceRun(
  ctx: ServerContext,
  sessionId: string,
): Promise<RunHandle | undefined> {
  const config = await loadConfig(ctx.projectDir, ctx.env);
  if (!isEvidenceEnabled(config)) return undefined;
  return (
    await beginEvidenceRun(
      ctx.projectDir,
      sessionId,
      { slug: "computer-use" },
      ctx.env,
    )
  ).run;
}

async function refreshFinalizedReport(run: RunHandle): Promise<void> {
  const manifest = await run.readManifest();
  if (
    !isEvidenceRun(manifest) ||
    manifest.sessionId !== run.manifest.sessionId ||
    manifest.status === "running"
  ) {
    return;
  }
  await writeEvidenceReport(run, manifest);
}

function runRelative(run: RunHandle, candidate: string): string | undefined {
  const absolute = path.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(run.dir, candidate);
  const relative = path.relative(run.dir, absolute);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? undefined
    : relative;
}

async function confinedArtifacts(
  run: RunHandle,
  candidates: readonly string[],
): Promise<string[]> {
  const realRun = await fs.promises.realpath(run.dir);
  const artifacts: string[] = [];
  for (const candidate of candidates) {
    const relative = runRelative(run, candidate);
    if (relative === undefined) continue;
    const absolute = path.join(run.dir, relative);
    try {
      const stat = await fs.promises.lstat(absolute);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const realArtifact = await fs.promises.realpath(absolute);
      if (realArtifact !== path.join(realRun, relative)) continue;
      artifacts.push(relative);
    } catch {
      continue;
    }
  }
  return artifacts;
}

function sanitizedTarget(
  target: Record<string, unknown> | undefined,
  typedValue: SanitizedTypedValue | undefined,
): Record<string, unknown> | undefined {
  const sanitized: Record<string, unknown> = {
    ...sanitizeActionTarget(target),
  };
  if (typedValue !== undefined) Object.assign(sanitized, typedValue);
  return Object.keys(sanitized).length === 0 ? undefined : sanitized;
}

/** Links only captures whose run-relative path is a confirmed artifact. */
function confirmedCaptures(
  run: RunHandle,
  captures: readonly EvidenceCaptureLink[],
  artifacts: readonly string[],
): EvidenceCaptureLink[] {
  const size = (value: number) => Number.isSafeInteger(value) && value > 0;
  return captures.flatMap(({ path: file, phase, width, height }) => {
    const relative = runRelative(run, file);
    return relative !== undefined && artifacts.includes(relative) && size(width) && size(height)
      ? [{ path: relative, phase, width, height }]
      : [];
  });
}

function confirmedTextArtifacts(
  textArtifacts: readonly EvidenceTextArtifactRecord[],
  artifacts: readonly string[],
): EvidenceTextArtifactRecord[] {
  return textArtifacts.map((item) => {
    if (item.status === "unavailable") return item;
    if (item.path !== undefined && artifacts.includes(item.path)) return item;
    return unavailableTextArtifact(
      item.origin,
      "Captured artifact could not be verified",
      item.capturedAt,
    );
  });
}

async function removeWrittenTextArtifacts(
  tool: string,
  run: RunHandle,
  textArtifacts: readonly EvidenceTextArtifactRecord[],
): Promise<void> {
  for (const item of textArtifacts) {
    if (item.status !== "captured" || item.path === undefined) continue;
    await run.removeArtifact("logs", path.basename(item.path)).catch((error) => {
      reportEvidenceFailure(tool, error);
    });
  }
}

function downgradeEvidenceArtifactInResult<T extends ToolReport>(
  result: T,
  reason: string,
): T {
  const data = result.data;
  if (data === undefined || !("evidenceArtifact" in data)) return result;
  const existing = data.evidenceArtifact;
  if (typeof existing !== "object" || existing === null) return result;
  const rec = existing as Record<string, unknown>;
  if (rec.status !== "captured") return result;
  return {
    ...result,
    data: {
      ...data,
      evidenceArtifact: {
        origin: rec.origin,
        kind: rec.kind,
        status: "unavailable",
        reason: sanitizeErrorText(reason),
      },
    },
  };
}

interface EvidenceAttempt {
  actionId: string;
  startedAt: Date;
  run?: RunHandle;
  sessionId?: string;
  tool: string;
  target?: Record<string, unknown>;
  typedValue?: SanitizedTypedValue;
  record: EvidenceRecordMeta;
}

async function startEvidenceAttempt<T>(
  ctx: ServerContext,
  options: McpEvidenceOptions<T>,
): Promise<EvidenceAttempt> {
  let run: RunHandle | undefined;
  if (options.sessionId !== undefined) {
    try {
      run = await evidenceRun(ctx, options.sessionId);
    } catch (error) {
      reportEvidenceFailure(options.tool, error);
    }
  }
  const typedValue =
    options.typedValue === undefined
      ? undefined
      : sanitizeTypedValue(
          options.typedValue.value,
          options.typedValue.inputType,
        );
  return {
    actionId: crypto.randomUUID(),
    startedAt: new Date(),
    run,
    sessionId: options.sessionId,
    tool: options.tool,
    target: sanitizedTarget(options.target, typedValue),
    typedValue,
    record:
      options.input === true
        ? { inputState: "not-attempted", captures: [], textArtifacts: [] }
        : { captures: [], textArtifacts: [] },
  };
}

async function ownedDisplay<T>(
  attempt: EvidenceAttempt,
  options: McpEvidenceOptions<T>,
): Promise<OwnedDisplayIdentity | undefined> {
  if (attempt.run === undefined || options.ownedDisplay === undefined) return undefined;
  try {
    return await options.ownedDisplay();
  } catch {
    return undefined;
  }
}

/**
 * Adds the focus learned during the operation, and marks the target as
 * xvfb-root only when both checks saw the same server.
 */
async function settleTarget<T>(
  attempt: EvidenceAttempt,
  options: McpEvidenceOptions<T>,
  before: OwnedDisplayIdentity | undefined,
): Promise<void> {
  const { focus } = attempt.record;
  const after = before === undefined ? undefined : await ownedDisplay(attempt, options);
  const verified = after !== undefined && after.display === before?.display && after.pid === before.pid && after.startTicks === before.startTicks;
  if (!verified && focus === undefined) return;
  const target = { ...options.target, ...(focus === undefined ? {} : { focus }) };
  attempt.target = sanitizedTarget(verified ? { ...target, coordinateSpace: "xvfb-root" } : target, attempt.typedValue);
}

function baseAction(
  attempt: EvidenceAttempt,
  status: EvidenceAction["status"],
): EvidenceAction {
  const action: EvidenceAction = {
    actionId: attempt.actionId,
    source: "mcp",
    tool: attempt.tool,
    startedAt: attempt.startedAt.toISOString(),
    durationMs: Date.now() - attempt.startedAt.getTime(),
    status,
  };
  if (attempt.sessionId !== undefined) action.sessionId = attempt.sessionId;
  if (attempt.target !== undefined) action.target = attempt.target;
  if (attempt.record.inputState !== undefined) action.inputState = attempt.record.inputState;
  return action;
}

async function successAction<T extends ToolReport>(
  attempt: EvidenceAttempt,
  options: McpEvidenceOptions<T>,
  result: T,
  run: RunHandle,
): Promise<EvidenceAction> {
  const errors = result.errors ?? [];
  const action = baseAction(
    attempt,
    result.evidenceStatus ?? (errors.length === 0 ? "ok" : "error"),
  );
  const optionPaths =
    options.artifacts === undefined ? [] : options.artifacts(result, run);
  const textPaths = attempt.record.textArtifacts.flatMap((item) =>
    item.status === "captured" && item.path !== undefined ? [item.path] : [],
  );
  const candidatePaths = [...new Set([...optionPaths, ...textPaths])];
  const artifacts =
    candidatePaths.length === 0
      ? []
      : await confinedArtifacts(run, candidatePaths);
  if (artifacts.length > 0) action.artifacts = artifacts;
  const captures = confirmedCaptures(run, attempt.record.captures, artifacts);
  if (captures.length > 0) action.captures = captures;
  const textArtifacts = confirmedTextArtifacts(attempt.record.textArtifacts, artifacts);
  if (textArtifacts.length > 0) action.textArtifacts = textArtifacts;
  if (errors.length > 0) {
    action.error = sanitizeErrorText(errors.join("; "));
  }
  return action;
}

async function recordBestEffort(
  tool: string,
  operation: () => Promise<void>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    reportEvidenceFailure(tool, error);
  }
}

function cappedTextArtifacts(
  textArtifacts: readonly EvidenceTextArtifactRecord[],
): EvidenceTextArtifactRecord[] {
  return textArtifacts.map((item) =>
    item.status === "unavailable"
      ? item
      : unavailableTextArtifact(
          item.origin,
          "Evidence run cap reached",
          item.capturedAt,
        ),
  );
}

async function handleCappedSuccess<T extends ToolReport>(
  attempt: EvidenceAttempt,
  options: McpEvidenceOptions<T>,
  result: T,
  action: EvidenceAction,
  run: RunHandle,
): Promise<T> {
  let next = result;
  const hasText = attempt.record.textArtifacts.length > 0;
  if (hasText) {
    await removeWrittenTextArtifacts(options.tool, run, attempt.record.textArtifacts);
    next = downgradeEvidenceArtifactInResult(next, "Evidence run cap reached");
  }
  if (options.onRecordingFailure !== undefined) {
    const failed = options.onRecordingFailure(next, "capped");
    // Capped means the caller record was dropped. The ordinary bounded
    // metadata path can retain the input's partial effect, without artifacts.
    await recordFailure(attempt, new Error(failed.errors?.join("; ")));
    return failed;
  }
  if (hasText) {
    const { artifacts: _a, captures: _c, ...base } = action;
    const metadataAction: EvidenceAction = {
      ...base,
      textArtifacts: cappedTextArtifacts(attempt.record.textArtifacts),
    };
    await recordBestEffort(options.tool, async () => {
      await appendAction(run, metadataAction);
    });
    if (options.refreshReportAfterRecord === true) {
      await recordBestEffort(options.tool, () => refreshFinalizedReport(run));
    }
  }
  return next;
}

async function recordSuccess<T extends ToolReport>(
  attempt: EvidenceAttempt,
  options: McpEvidenceOptions<T>,
  result: T,
): Promise<T> {
  const run = attempt.run;
  if (run === undefined) return result;
  try {
    const action = await successAction(attempt, options, result, run);
    if (options.onRecordingFailure !== undefined &&
        (action.artifacts?.length ?? 0) !== (options.artifacts?.(result, run).length ?? 0)) {
      throw new Error("Requested evidence attachments could not be verified");
    }
    const appended = await appendAction(run, action);
    if (appended.outcome === "capped") {
      return await handleCappedSuccess(attempt, options, result, action, run);
    }
    // Both appended and truncated mean the caller record was written.
  } catch (error) {
    reportEvidenceFailure(options.tool, error);
    const downgraded =
      attempt.record.textArtifacts.length > 0
        ? downgradeEvidenceArtifactInResult(
            result,
            "Evidence journal write could not be confirmed",
          )
        : result;
    // A thrown append can have an uncertain write result. Do not retry it or
    // create a duplicate record, and do not discard the operation's result.
    return options.onRecordingFailure?.(downgraded, "unconfirmed") ?? downgraded;
  }
  if (options.refreshReportAfterRecord === true) {
    await recordBestEffort(options.tool, () => refreshFinalizedReport(run));
  }
  return result;
}

async function recordFailure(
  attempt: EvidenceAttempt,
  error: unknown,
): Promise<void> {
  const run = attempt.run;
  if (run === undefined) return;
  await recordBestEffort(attempt.tool, async () => {
    const status = attempt.tool === "desktop_wait"
      ? (error instanceof ObservationTimeoutError ? "timeout" : "error")
      : evidenceStatus(error);
    const action = baseAction(attempt, status);
    action.error = sanitizeErrorText(
      error instanceof Error ? error.message : String(error),
    );
    if (attempt.record.textArtifacts.length > 0) {
      await removeWrittenTextArtifacts(attempt.tool, run, attempt.record.textArtifacts);
      action.textArtifacts = attempt.record.textArtifacts.map((item) =>
        item.status === "unavailable"
          ? item
          : unavailableTextArtifact(
              item.origin,
              action.error ?? "Tool failed before recording artifact",
              item.capturedAt,
            ),
      );
    }
    await appendAction(run, action);
  });
}

export async function withMcpEvidence<T extends ToolReport>(
  ctx: ServerContext,
  options: McpEvidenceOptions<T>,
  operation: (evidence: EvidenceOperationContext) => Promise<T>,
): Promise<T> {
  const attempt = await startEvidenceAttempt(ctx, options);
  const before = await ownedDisplay(attempt, options);
  let result: T;
  try {
    result = await operation({
      actionId: attempt.actionId,
      run: attempt.run,
      record: attempt.record,
    });
  } catch (error) {
    await settleTarget(attempt, options, before);
    await recordFailure(attempt, error);
    throw error;
  }
  await settleTarget(attempt, options, before);
  return await recordSuccess(attempt, options, result);
}
