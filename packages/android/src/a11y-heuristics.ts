/**
 * Heuristic accessibility checks over a `uiautomator dump` hierarchy (#358).
 *
 * These checks are intentionally labeled heuristic and never reuse Google's
 * Android Accessibility Test Framework (ATF) check names. Clipping, overlap,
 * and contrast cannot be measured reliably from a UI-tree dump and are always
 * reported as `unknown`.
 */

import {
  effectiveClass,
  flag,
  formatUiBounds,
  parseUiBounds,
  parseUiHierarchy,
  shortId,
  type UiHierarchy,
  type UiNode,
} from "./ui-tree-parse.js";

export { formatUiBounds, parseUiBounds, type UiBounds } from "./ui-tree-parse.js";

export const MIN_TOUCH_TARGET_DP = 48;
export const DEFAULT_MAX_A11Y_FINDINGS = 50;
const MAX_EVIDENCE_SUMMARY_CHARS = 1000;
const MAX_EVIDENCE_STEP_CHARS = 120;
const MAX_NODE_DESCRIPTOR_LABEL_CHARS = 80;

/** Heuristic check names for #352 evidence records (distinct from ATF check names). */
export const ANDROID_A11Y_HEURISTIC_CHECKS = {
  smallTouchTarget: "heuristic:android-small-touch-target",
  unlabeledClickable: "heuristic:android-unlabeled-clickable",
  clipping: "heuristic:android-clipping",
  overlap: "heuristic:android-overlap",
  contrast: "heuristic:android-contrast",
} as const;

export type AndroidAccessibilityFindingKind =
  | "small-touch-target"
  | "unlabeled-clickable";

export type AndroidAccessibilityCheckStatus = "passed" | "failed" | "unknown";

export type AndroidAccessibilityUnknownCategory =
  | "clipping"
  | "overlap"
  | "contrast";

export interface AndroidAccessibilityFinding {
  heuristic: true;
  check:
    | typeof ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget
    | typeof ANDROID_A11Y_HEURISTIC_CHECKS.unlabeledClickable;
  kind: AndroidAccessibilityFindingKind;
  node: string;
  bounds?: string;
  widthPx?: number;
  heightPx?: number;
  widthDp?: number;
  heightDp?: number;
  minDp?: number;
  message: string;
}

export interface AndroidAccessibilityEvidenceCheck {
  name: string;
  status: AndroidAccessibilityCheckStatus;
  summary: string;
  step?: string;
}

export interface AndroidAccessibilityCounts {
  smallTouchTarget: number;
  unlabeledClickable: number;
  unmeasuredBounds: number;
}

export interface AndroidAccessibilityReport {
  heuristic: true;
  density: number | null;
  clickableNodes: number;
  findings: AndroidAccessibilityFinding[];
  totalFindings: number;
  truncatedFindings: boolean;
  truncatedChecks?: boolean;
  notice?: string;
  counts: AndroidAccessibilityCounts;
  unknown: Record<AndroidAccessibilityUnknownCategory, "unknown">;
  checks: AndroidAccessibilityEvidenceCheck[];
}

export interface AnalyzeAccessibilityOptions {
  /** Screen density in dpi (from `wm density`). When absent, target size reports `unknown`. */
  density?: number | null;
  /** Applied to node text/label values before formatting into findings and summaries. */
  redact?: (value: string) => string;
  /** Maximum individual findings kept in `findings` (counts and checks always reflect all). */
  maxFindings?: number;
}

const CONTROL_OR_BIDI_PATTERN =
  "[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]";
const CONTROL_OR_BIDI_TEST_RE = new RegExp(CONTROL_OR_BIDI_PATTERN);
const CONTROL_OR_BIDI_REPLACE_RE = new RegExp(CONTROL_OR_BIDI_PATTERN, "g");

function sanitizeSingleLine(value: string, maxChars: number): string {
  const cleaned = value.replace(CONTROL_OR_BIDI_REPLACE_RE, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

function validDensity(density: number | null | undefined): number | null {
  if (typeof density !== "number" || !Number.isFinite(density) || density <= 0) {
    return null;
  }
  return density;
}

/** Convert pixels to display-independent pixels (`dp = px * 160 / density`), rounded to 0.1dp. */
export function pxToDp(px: number, density: number): number {
  return Math.round((px * 1600) / density) / 10;
}

function isSmallerThanMinDp(px: number, density: number): boolean {
  if (Number.isSafeInteger(px) && Number.isSafeInteger(density)) {
    return BigInt(px) * 160n < BigInt(MIN_TOUCH_TARGET_DP) * BigInt(density);
  }
  return px * 160 < MIN_TOUCH_TARGET_DP * density;
}

function hasOwnLabel(node: UiNode): boolean {
  return firstOwnLabel(node) !== undefined;
}

/**
 * Walk non-clickable descendants of a clickable node to find an inherited label.
 * Nested clickable descendants are separate interactive controls and do not
 * lend their labels to an outer clickable container.
 */
function hasInheritedLabel(root: UiNode): boolean {
  const stack: UiNode[] = [...root.children];
  while (stack.length > 0) {
    const child = stack.pop()!;
    if (flag(child, "clickable")) continue;
    if (hasOwnLabel(child)) return true;
    for (const grandchild of child.children) {
      stack.push(grandchild);
    }
  }
  return false;
}

function hasAccessibleLabel(node: UiNode): boolean {
  return hasOwnLabel(node) || hasInheritedLabel(node);
}

function firstOwnLabel(node: UiNode): string | undefined {
  for (const attr of ["text", "content-desc", "hint"] as const) {
    const value = (node.attrs[attr] ?? "").trim();
    if (value !== "") return value;
  }
  return undefined;
}

function describeNode(node: UiNode, redact: (value: string) => string): string {
  const parts: string[] = [effectiveClass(node)];
  const label = firstOwnLabel(node);
  if (label !== undefined) {
    const safeLabel = sanitizeSingleLine(redact(label), MAX_NODE_DESCRIPTOR_LABEL_CHARS);
    parts.push(JSON.stringify(safeLabel));
  }
  const id = node.attrs["resource-id"] ?? "";
  if (id !== "") {
    parts.push(`id=${sanitizeSingleLine(redact(shortId(id, node.attrs.package)), 64)}`);
  }
  const parsedBounds = parseUiBounds(node.attrs.bounds);
  if (parsedBounds !== null) {
    parts.push(formatUiBounds(parsedBounds));
  }
  if (node.attrs.enabled === "false") {
    parts.push("disabled");
  }
  return sanitizeSingleLine(redact(parts.join(" ")), 200);
}

function collectClickableNodes(hierarchy: UiHierarchy): UiNode[] {
  const clickables: UiNode[] = [];
  const stack: UiNode[] = [...hierarchy.roots].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (flag(node, "clickable")) {
      clickables.push(node);
    }
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      stack.push(node.children[i]!);
    }
  }
  return clickables;
}

function buildTouchTargetCheck(
  nodeCount: number,
  clickableNodes: number,
  density: number | null,
  counts: AndroidAccessibilityCounts,
): AndroidAccessibilityEvidenceCheck {
  const name = ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget;
  if (nodeCount === 0) {
    return {
      name,
      status: "unknown",
      summary: "Heuristic not run: UI dump contains no nodes.",
    };
  }
  if (density === null) {
    return {
      name,
      status: "unknown",
      summary:
        `Heuristic unknown: screen density unavailable to convert bounds to dp ` +
        `for ${clickableNodes} clickable node(s).`,
    };
  }
  if (counts.smallTouchTarget > 0) {
    const unmeasured =
      counts.unmeasuredBounds > 0
        ? ` (${counts.unmeasuredBounds} clickable node(s) had unparseable bounds)`
        : "";
    return {
      name,
      status: "failed",
      summary: sanitizeSingleLine(
        `Heuristic: ${counts.smallTouchTarget}/${clickableNodes} clickable <${MIN_TOUCH_TARGET_DP}dp at ${density}dpi${unmeasured}.`,
        MAX_EVIDENCE_SUMMARY_CHARS,
      ),
    };
  }
  if (counts.unmeasuredBounds > 0) {
    return {
      name,
      status: "unknown",
      summary:
        `Heuristic unknown: ${counts.unmeasuredBounds}/${clickableNodes} clickable lacked valid bounds at ${density}dpi.`,
    };
  }
  return {
    name,
    status: "passed",
    summary:
      `Heuristic: 0/${clickableNodes} clickable <${MIN_TOUCH_TARGET_DP}dp at ${density}dpi (not a replacement for ATF).`,
  };
}

function buildUnlabeledCheck(
  nodeCount: number,
  clickableNodes: number,
  unlabeledCount: number,
): AndroidAccessibilityEvidenceCheck {
  const name = ANDROID_A11Y_HEURISTIC_CHECKS.unlabeledClickable;
  if (nodeCount === 0) {
    return {
      name,
      status: "unknown",
      summary: "Heuristic not run: UI dump contains no nodes.",
    };
  }
  if (unlabeledCount > 0) {
    return {
      name,
      status: "failed",
      summary:
        `Heuristic: ${unlabeledCount}/${clickableNodes} clickable lacked text, content-desc, or hint.`,
    };
  }
  return {
    name,
    status: "passed",
    summary:
      `Heuristic: all ${clickableNodes} clickable node(s) had labels (not a replacement for ATF).`,
  };
}

function unknownCategoryChecks(): AndroidAccessibilityEvidenceCheck[] {
  return [
    {
      name: ANDROID_A11Y_HEURISTIC_CHECKS.clipping,
      status: "unknown",
      summary: "Unknown from uiautomator dump; use visual review or ATF.",
    },
    {
      name: ANDROID_A11Y_HEURISTIC_CHECKS.overlap,
      status: "unknown",
      summary: "Unknown from uiautomator dump; use visual review or ATF.",
    },
    {
      name: ANDROID_A11Y_HEURISTIC_CHECKS.contrast,
      status: "unknown",
      summary: "Unknown from uiautomator dump; use ATF for color contrast.",
    },
  ];
}

function maybeSmallTargetFinding(
  node: UiNode,
  density: number,
  redact: (value: string) => string,
  counts: AndroidAccessibilityCounts,
): AndroidAccessibilityFinding | undefined {
  const bounds = parseUiBounds(node.attrs.bounds);
  if (bounds === null) {
    counts.unmeasuredBounds += 1;
    return undefined;
  }
  const smallWidth = isSmallerThanMinDp(bounds.widthPx, density);
  const smallHeight = isSmallerThanMinDp(bounds.heightPx, density);
  if (!smallWidth && !smallHeight) return undefined;
  counts.smallTouchTarget += 1;
  const widthDp = pxToDp(bounds.widthPx, density);
  const heightDp = pxToDp(bounds.heightPx, density);
  const descriptor = describeNode(node, redact);
  return {
    heuristic: true,
    check: ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget,
    kind: "small-touch-target",
    node: descriptor,
    bounds: formatUiBounds(bounds),
    widthPx: bounds.widthPx,
    heightPx: bounds.heightPx,
    widthDp,
    heightDp,
    minDp: MIN_TOUCH_TARGET_DP,
    message:
      `Heuristic: clickable ${descriptor} is ${widthDp}x${heightDp}dp ` +
      `(${bounds.widthPx}x${bounds.heightPx}px at ${density}dpi), smaller than ${MIN_TOUCH_TARGET_DP}dp.`,
  };
}

function maybeUnlabeledFinding(
  node: UiNode,
  redact: (value: string) => string,
  counts: AndroidAccessibilityCounts,
): AndroidAccessibilityFinding | undefined {
  if (hasAccessibleLabel(node)) return undefined;
  counts.unlabeledClickable += 1;
  const descriptor = describeNode(node, redact);
  const parsedBounds = parseUiBounds(node.attrs.bounds);
  return {
    heuristic: true,
    check: ANDROID_A11Y_HEURISTIC_CHECKS.unlabeledClickable,
    kind: "unlabeled-clickable",
    node: descriptor,
    ...(parsedBounds === null ? {} : { bounds: formatUiBounds(parsedBounds) }),
    message:
      `Heuristic: clickable ${descriptor} has no text, content-desc, or hint ` +
      "on itself or its non-clickable descendants.",
  };
}

/** Run the two UI-tree accessibility heuristics on a parsed Android hierarchy. */
export function analyzeUiHierarchyAccessibility(
  hierarchy: UiHierarchy,
  opts: AnalyzeAccessibilityOptions = {},
): AndroidAccessibilityReport {
  const density = validDensity(opts.density);
  const redact = opts.redact ?? ((value: string) => value);
  const maxFindings =
    opts.maxFindings === undefined
      ? DEFAULT_MAX_A11Y_FINDINGS
      : Math.max(0, Math.floor(opts.maxFindings));
  const clickables = collectClickableNodes(hierarchy);
  const counts: AndroidAccessibilityCounts = {
    smallTouchTarget: 0,
    unlabeledClickable: 0,
    unmeasuredBounds: 0,
  };
  const findings: AndroidAccessibilityFinding[] = [];
  let totalFindings = 0;

  const pushFinding = (finding: AndroidAccessibilityFinding | undefined): void => {
    if (finding === undefined) return;
    totalFindings += 1;
    if (findings.length < maxFindings) {
      findings.push(finding);
    }
  };

  for (const node of clickables) {
    if (density !== null) {
      pushFinding(maybeSmallTargetFinding(node, density, redact, counts));
    }
    pushFinding(maybeUnlabeledFinding(node, redact, counts));
  }

  const checks: AndroidAccessibilityEvidenceCheck[] = [
    buildTouchTargetCheck(hierarchy.nodeCount, clickables.length, density, counts),
    buildUnlabeledCheck(hierarchy.nodeCount, clickables.length, counts.unlabeledClickable),
    ...unknownCategoryChecks(),
  ];

  const truncatedFindings = totalFindings > findings.length;
  return {
    heuristic: true,
    density,
    clickableNodes: clickables.length,
    findings,
    totalFindings,
    truncatedFindings,
    ...(truncatedFindings
      ? {
          notice:
            `[truncated: ${findings.length} of ${totalFindings} accessibility findings shown, ` +
            `maxAccessibilityFindings ${maxFindings}]`,
        }
      : {}),
    counts,
    unknown: {
      clipping: "unknown",
      overlap: "unknown",
      contrast: "unknown",
    },
    checks,
  };
}

function findingsTruncationNotice(
  shown: number,
  total: number,
  maxChars: number,
  checksOmitted = false,
): string {
  if (checksOmitted && total === 0) {
    return (
      `[truncated: accessibility checks omitted to fit maxChars ${maxChars}. ` +
      `Raise maxChars to see the rest.]`
    );
  }
  const omitted = checksOmitted ? " and checks omitted" : "";
  return (
    `[truncated: ${shown} of ${total} accessibility findings shown${omitted}, ` +
    `maxChars ${maxChars}. Raise maxChars to see the rest.]`
  );
}

export function serializedAccessibilityChars(
  report: AndroidAccessibilityReport,
): number {
  return JSON.stringify({ accessibility: report }, null, 2).length;
}

export function minimalBudgetReport(
  report: AndroidAccessibilityReport,
  maxChars: number,
): AndroidAccessibilityReport {
  return {
    ...report,
    findings: [],
    checks: [],
    truncatedFindings: report.totalFindings > 0,
    truncatedChecks: true,
    notice: findingsTruncationNotice(0, report.totalFindings, maxChars, true),
  };
}

export function emptyFindingsWithChecks(
  report: AndroidAccessibilityReport,
  maxChars: number,
): AndroidAccessibilityReport {
  return {
    ...report,
    findings: [],
    truncatedFindings: report.totalFindings > 0,
    ...(report.totalFindings > 0
      ? { notice: findingsTruncationNotice(0, report.totalFindings, maxChars) }
      : {}),
  };
}

/**
 * Trim `report.findings` (and, at very small `maxChars`, `report.checks`) so
 * `serializedAccessibilityChars(result) + treeChars <= maxChars` holds for
 * every valid `maxChars`.
 */
export function fitAccessibilityReportToBudget(
  report: AndroidAccessibilityReport,
  maxChars: number,
  treeChars: number,
): AndroidAccessibilityReport {
  if (serializedAccessibilityChars(report) + treeChars <= maxChars) {
    return report;
  }
  const emptyWithChecks = emptyFindingsWithChecks(report, maxChars);
  if (serializedAccessibilityChars(emptyWithChecks) + treeChars > maxChars) {
    return minimalBudgetReport(report, maxChars);
  }
  const kept: AndroidAccessibilityFinding[] = [];
  for (const finding of report.findings) {
    const candidateFindings = [...kept, finding];
    const candidateTruncated = candidateFindings.length < report.totalFindings;
    const candidate: AndroidAccessibilityReport = {
      ...report,
      findings: candidateFindings,
      truncatedFindings: candidateTruncated,
      ...(candidateTruncated
        ? {
            notice: findingsTruncationNotice(
              candidateFindings.length,
              report.totalFindings,
              maxChars,
            ),
          }
        : {}),
    };
    if (serializedAccessibilityChars(candidate) + treeChars > maxChars) break;
    kept.push(finding);
  }
  const truncatedFindings = kept.length < report.totalFindings;
  return {
    ...report,
    findings: kept,
    truncatedFindings,
    ...(truncatedFindings
      ? {
          notice: findingsTruncationNotice(kept.length, report.totalFindings, maxChars),
        }
      : {}),
  };
}

/** Run the two UI-tree accessibility heuristics directly on raw `uiautomator dump` XML. */
export function analyzeUiTreeAccessibility(
  xml: string,
  opts: AnalyzeAccessibilityOptions = {},
): AndroidAccessibilityReport {
  return analyzeUiHierarchyAccessibility(parseUiHierarchy(xml), opts);
}

/**
 * Format heuristic report checks for #352 evidence documents (`checks` array),
 * optionally attaching a step label validated against the evidence schema bounds.
 */
export function toAndroidAccessibilityEvidenceChecks(
  report: AndroidAccessibilityReport,
  opts: { step?: string } = {},
): AndroidAccessibilityEvidenceCheck[] {
  if (report.truncatedChecks === true || report.checks.length === 0) {
    throw new Error(
      "Accessibility checks were omitted to fit maxChars; raise maxChars or call analyzeUiTreeAccessibility()",
    );
  }
  const step = opts.step;
  if (step !== undefined) {
    if (
      step.length === 0 ||
      step.length > MAX_EVIDENCE_STEP_CHARS ||
      CONTROL_OR_BIDI_TEST_RE.test(step)
    ) {
      throw new Error(
        `Invalid evidence step label: must be nonempty, single-line, control-free, and at most ${MAX_EVIDENCE_STEP_CHARS} characters`,
      );
    }
  }
  return report.checks.map((check) => ({
    name: check.name,
    status: check.status,
    summary: sanitizeSingleLine(check.summary, MAX_EVIDENCE_SUMMARY_CHARS),
    ...(step === undefined ? {} : { step }),
  }));
}
