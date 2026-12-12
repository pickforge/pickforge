import fs from "node:fs";
import path from "node:path";
import { sanitizeErrorText } from "./evidence-sanitize.js";
import { redactSecrets } from "./redact.js";
import type { RunHandle } from "./run.js";

/** Maximum size for a single captured text artifact, matching Rust schema v4 (#352/#388). */
export const MAX_TEXT_EVIDENCE_BYTES = 4 * 1024 * 1024;
export const TEXT_ARTIFACT_MEDIA_TYPE = "text/plain; charset=utf-8" as const;

export type EvidenceTextArtifactKind = "tree" | "log" | "report";

export type EvidenceTextArtifactOrigin =
  | "android-ui-tree"
  | "android-logcat"
  | "devtools-accessibility"
  | "devtools-console"
  | "lighthouse"
  | "atspi-tree";

export type EvidenceTextArtifactFormat = "text" | "json" | "xml" | "html";

/**
 * Structured metadata for a captured or unavailable UI tree, log, or report
 * artifact attached to an `EvidenceAction` (#388). Matches the schema v4
 * artifact origins and inert-text contract from #352.
 */
export interface EvidenceTextArtifactRecord {
  kind: EvidenceTextArtifactKind;
  origin: EvidenceTextArtifactOrigin;
  status: "captured" | "unavailable";
  /** Run-relative path (`logs/<origin>-<actionId>.txt`), also listed in `artifacts`. */
  path?: string;
  format?: EvidenceTextArtifactFormat;
  mediaType?: typeof TEXT_ARTIFACT_MEDIA_TYPE;
  bytes?: number;
  capturedAt: string;
  /** Single-line redacted reason when `status === "unavailable"`. */
  reason?: string;
}

export interface SaveTextEvidenceArtifactOptions {
  actionId: string;
  origin: EvidenceTextArtifactOrigin;
  content: string;
  format?: EvidenceTextArtifactFormat;
  preserveXmlPasswordFlags?: boolean;
  capturedAt?: string;
  maxBytes?: number;
}

export interface SavedTextEvidenceArtifact {
  record: EvidenceTextArtifactRecord;
  absolutePath?: string;
}

const ORIGIN_TO_KIND: Readonly<Record<EvidenceTextArtifactOrigin, EvidenceTextArtifactKind>> = {
  "android-ui-tree": "tree",
  "android-logcat": "log",
  "devtools-accessibility": "tree",
  "devtools-console": "log",
  lighthouse: "report",
  "atspi-tree": "tree",
};

const VALID_FORMATS = new Set<string>(["text", "json", "xml", "html"]);
const SAFE_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.txt$/;

export function textArtifactKindForOrigin(
  origin: EvidenceTextArtifactOrigin,
): EvidenceTextArtifactKind {
  return ORIGIN_TO_KIND[origin];
}

export function detectTextArtifactFormat(content: string): EvidenceTextArtifactFormat {
  const trimmed = content.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // Not valid JSON; fall through to plain text.
    }
  }
  const lower = trimmed.slice(0, 16).toLowerCase();
  if (lower.startsWith("<!doctype html") || lower.startsWith("<html")) {
    return "html";
  }
  if (trimmed.startsWith("<")) return "xml";
  return "text";
}

export function unavailableTextArtifact(
  origin: EvidenceTextArtifactOrigin,
  reason: string,
  capturedAt: string = new Date().toISOString(),
): EvidenceTextArtifactRecord {
  const cleaned = sanitizeErrorText(reason)
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return {
    kind: textArtifactKindForOrigin(origin),
    origin,
    status: "unavailable",
    capturedAt,
    reason: cleaned.length > 0 ? cleaned : "Capture unavailable",
  };
}

function sanitizeActionFilePart(actionId: string): string {
  const cleaned = actionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "action";
}

/**
 * Redact and store a UI tree, log, or report as an inert UTF-8 `.txt` artifact
 * under `logs/` in `run`. Never throws: oversized payloads or I/O failures
 * return an `unavailable` record with a redacted reason.
 */
export async function saveTextEvidenceArtifact(
  run: RunHandle,
  opts: SaveTextEvidenceArtifactOptions,
): Promise<SavedTextEvidenceArtifact> {
  const capturedAt = opts.capturedAt ?? new Date().toISOString();
  const limit = opts.maxBytes ?? MAX_TEXT_EVIDENCE_BYTES;
  if (Buffer.byteLength(opts.content, "utf8") > limit) {
    return {
      record: unavailableTextArtifact(
        opts.origin,
        "Text artifact exceeds 4 MiB limit",
        capturedAt,
      ),
    };
  }
  const redacted = redactSecrets(opts.content, {
    preserveXmlPasswordFlags: opts.preserveXmlPasswordFlags === true,
  });
  const bytes = Buffer.byteLength(redacted, "utf8");
  if (bytes > limit) {
    return {
      record: unavailableTextArtifact(
        opts.origin,
        "Text artifact exceeds 4 MiB limit after redaction",
        capturedAt,
      ),
    };
  }
  const format = opts.format ?? detectTextArtifactFormat(redacted);
  const filename = `${opts.origin}-${sanitizeActionFilePart(opts.actionId)}.txt`;
  try {
    const absolutePath = await run.captureArtifact("logs", filename, async (outPath) => {
      await fs.promises.writeFile(outPath, redacted, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
    });
    return {
      absolutePath,
      record: {
        kind: textArtifactKindForOrigin(opts.origin),
        origin: opts.origin,
        status: "captured",
        path: path.posix.join("logs", filename),
        format,
        mediaType: TEXT_ARTIFACT_MEDIA_TYPE,
        bytes,
        capturedAt,
      },
    };
  } catch (error) {
    return {
      record: unavailableTextArtifact(
        opts.origin,
        error instanceof Error ? error.message : String(error),
        capturedAt,
      ),
    };
  }
}

function isSafeLogRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("logs/")) return false;
  const parts = value.split("/");
  if (parts.length !== 2) return false;
  const base = parts[1]!;
  return !base.includes("..") && SAFE_BASENAME_RE.test(base);
}

function validCapturedTextFields(record: Record<string, unknown>): boolean {
  if (!isSafeLogRelativePath(record.path)) return false;
  if (typeof record.format !== "string" || !VALID_FORMATS.has(record.format)) return false;
  if (record.mediaType !== TEXT_ARTIFACT_MEDIA_TYPE) return false;
  if (typeof record.bytes !== "number" || !Number.isInteger(record.bytes)) return false;
  if (record.bytes < 0 || record.bytes > MAX_TEXT_EVIDENCE_BYTES) return false;
  return record.reason === undefined;
}

function validUnavailableTextFields(record: Record<string, unknown>): boolean {
  if (typeof record.reason !== "string" || record.reason.length === 0) return false;
  if (record.path !== undefined || record.format !== undefined) return false;
  return record.bytes === undefined && record.mediaType === undefined;
}

export function validTextArtifactRecord(
  value: unknown,
): value is EvidenceTextArtifactRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.origin !== "string") return false;
  const expectedKind = ORIGIN_TO_KIND[record.origin as EvidenceTextArtifactOrigin];
  if (expectedKind === undefined || record.kind !== expectedKind) return false;
  if (typeof record.capturedAt !== "string" || record.capturedAt.length === 0) {
    return false;
  }
  if (record.status === "captured") return validCapturedTextFields(record);
  if (record.status === "unavailable") return validUnavailableTextFields(record);
  return false;
}

export function validTextArtifactList(value: unknown): value is EvidenceTextArtifactRecord[] {
  return Array.isArray(value) && value.every(validTextArtifactRecord);
}
