/**
 * Compact text form of a `uiautomator dump` hierarchy for agents.
 *
 * The rules follow callstack/agent-device's Android snapshot: a node stays
 * when it carries text, a content description or a resource id, or when a
 * touch can act on it. Other nodes are dropped and their kept descendants
 * move up to the nearest kept ancestor, so the hierarchy stays readable.
 * Bounds stay in device pixels, so they can go straight to `input tap`.
 */

import {
  analyzeUiHierarchyAccessibility,
  emptyFindingsWithChecks,
  fitAccessibilityReportToBudget,
  minimalBudgetReport,
  serializedAccessibilityChars,
  type AndroidAccessibilityReport,
} from "./a11y-heuristics.js";
import {
  effectiveClass,
  flag,
  formatUiBounds,
  isEditable,
  keepUiNode,
  parseUiBounds,
  parseUiHierarchy,
  shortId,
  type UiHierarchy,
  type UiNode,
} from "./ui-tree-parse.js";

export type { UiHierarchy, UiNode } from "./ui-tree-parse.js";

export const DEFAULT_COMPACT_MAX_CHARS = 20_000;
export const DEFAULT_RAW_MAX_CHARS = 200_000;
export const MIN_UI_TREE_MAX_CHARS = 1_000;
export const MAX_UI_TREE_MAX_CHARS = 1_000_000;
/** Longer text and labels are cut, so one paragraph cannot fill the budget. */
export const MAX_NODE_TEXT_CHARS = 200;

function quote(value: string): string {
  const cut =
    value.length > MAX_NODE_TEXT_CHARS
      ? `${value.slice(0, MAX_NODE_TEXT_CHARS)}…`
      : value;
  return JSON.stringify(cut);
}

function labelParts(
  node: UiNode,
  parentPackage: string | undefined,
  redact: (value: string) => string,
): string[] {
  const a = node.attrs;
  const parts: string[] = [];
  const text = a.text ?? "";
  const desc = a["content-desc"] ?? "";
  const hint = a.hint ?? "";
  const id = a["resource-id"] ?? "";
  // Redact whole decoded values before quoting and cutting, so neither the
  // JSON escaping nor the cut can hide part of a secret from the patterns.
  if (text !== "") parts.push(quote(redact(text)));
  if (desc !== "" && desc !== text) parts.push(`desc=${quote(redact(desc))}`);
  if (hint !== "" && hint !== text && hint !== desc) parts.push(`hint=${quote(redact(hint))}`);
  if (id !== "") parts.push(`id=${shortId(id, a.package)}`);
  if (a.package !== undefined && a.package !== parentPackage) parts.push(`pkg=${a.package}`);
  return parts;
}

const TRUE_FLAGS = ["clickable", "long-clickable", "scrollable"] as const;
const STATE_FLAGS = ["selected", "focused", "password"] as const;

function stateParts(node: UiNode): string[] {
  const parts: string[] = TRUE_FLAGS.filter((name) => flag(node, name));
  if (isEditable(node)) parts.push("editable");
  if (flag(node, "checkable")) parts.push(flag(node, "checked") ? "checked" : "unchecked");
  parts.push(...STATE_FLAGS.filter((name) => flag(node, name)));
  if (node.attrs.enabled === "false") parts.push("disabled");
  return parts;
}

function formatNode(
  node: UiNode,
  depth: number,
  parentPackage: string | undefined,
  redact: (value: string) => string,
): string {
  const parsedBounds = parseUiBounds(node.attrs.bounds);
  const bounds = parsedBounds === null ? [] : [formatUiBounds(parsedBounds)];
  const parts = [
    effectiveClass(node),
    ...labelParts(node, parentPackage, redact),
    ...bounds,
    ...stateParts(node),
  ];
  return `${"  ".repeat(depth)}${parts.join(" ")}`;
}

interface CompactLine {
  depth: number;
  node: UiNode;
  parentPackage: string | undefined;
}

function collectLines(hierarchy: UiHierarchy): CompactLine[] {
  const lines: CompactLine[] = [];
  const visit = (
    node: UiNode,
    depth: number,
    parentPackage: string | undefined,
  ): void => {
    const kept = keepUiNode(node);
    if (kept) {
      lines.push({ depth, node, parentPackage });
    }
    const childDepth = kept ? depth + 1 : depth;
    const childPackage = kept ? node.attrs.package : parentPackage;
    for (const child of node.children) {
      visit(child, childDepth, childPackage);
    }
  };
  for (const root of hierarchy.roots) {
    visit(root, 0, undefined);
  }
  return lines;
}

export interface CompactUiTreeOptions {
  maxChars?: number;
  /** Applied to each label value before quoting, then to each line. */
  redact?: (value: string) => string;
  /** Screen density in dpi for heuristic 48dp touch-target checks (#358). */
  density?: number | null;
  /** When true, attach heuristic accessibility findings and #352 checks (#358). */
  accessibility?: boolean;
  /** Maximum individual heuristic findings kept when `accessibility` is true. */
  maxAccessibilityFindings?: number;
  /** Option name shown in the truncation notice (defaults to `"maxChars"`). */
  maxCharsLabel?: string;
}

export interface CompactUiTree {
  tree: string;
  /** Nodes in `tree`. */
  nodes: number;
  /** Nodes kept by the compact rules, before the size limit. */
  keptNodes: number;
  /** Nodes in the raw dump. */
  totalNodes: number;
  truncated: boolean;
  empty: boolean;
  rotation?: number;
  accessibility?: AndroidAccessibilityReport;
}

export function assertUiTreeMaxChars(maxChars: number): void {
  if (
    !Number.isInteger(maxChars) ||
    maxChars < MIN_UI_TREE_MAX_CHARS ||
    maxChars > MAX_UI_TREE_MAX_CHARS
  ) {
    throw new Error(
      `Invalid maxChars ${maxChars}: expected an integer from ` +
        `${MIN_UI_TREE_MAX_CHARS} to ${MAX_UI_TREE_MAX_CHARS}`,
    );
  }
}

function truncationNotice(
  shown: number,
  kept: number,
  maxChars: number,
  maxCharsLabel = "maxChars",
): string {
  return (
    `[truncated: ${shown} of ${kept} nodes shown, maxChars ${maxChars}. ` +
    `Raise ${maxCharsLabel} to see the rest.]`
  );
}

function formatTreeWithBudget(
  formatted: string[],
  keptNodes: number,
  treeBudget: number,
  maxChars: number,
  maxCharsLabel: string,
): { tree: string; nodes: number; truncated: boolean } {
  const full = formatted.join("\n");
  if (full.length <= treeBudget) {
    return { tree: full, nodes: keptNodes, truncated: false };
  }
  const notice = truncationNotice(keptNodes, keptNodes, maxChars, maxCharsLabel);
  const budget = Math.max(0, treeBudget - notice.length - 1);
  const out: string[] = [];
  let used = 0;
  for (const text of formatted) {
    const cost = text.length + (out.length === 0 ? 0 : 1);
    if (used + cost > budget) {
      break;
    }
    out.push(text);
    used += cost;
  }
  const shown = out.length;
  out.push(truncationNotice(shown, keptNodes, maxChars, maxCharsLabel));
  return { tree: out.join("\n"), nodes: shown, truncated: true };
}

function isAccessibilityTruncated(report: AndroidAccessibilityReport): boolean {
  return report.truncatedFindings || report.truncatedChecks === true;
}

function chooseTreeShare(
  rawAccessibility: AndroidAccessibilityReport,
  maxChars: number,
): number {
  const withChecks = emptyFindingsWithChecks(rawAccessibility, maxChars);
  const remainingWithChecks = maxChars - serializedAccessibilityChars(withChecks);
  if (remainingWithChecks >= 200) {
    return rawAccessibility.findings.length > 0
      ? Math.max(200, Math.floor(remainingWithChecks * 0.6))
      : remainingWithChecks;
  }
  const minimal = minimalBudgetReport(rawAccessibility, maxChars);
  return Math.max(0, maxChars - serializedAccessibilityChars(minimal));
}

function finalizeCompactWithAccessibility(
  formatted: string[],
  keptNodes: number,
  maxChars: number,
  maxCharsLabel: string,
  rawAccessibility: AndroidAccessibilityReport | undefined,
): {
  tree: string;
  nodes: number;
  truncated: boolean;
  accessibility?: AndroidAccessibilityReport;
} {
  if (rawAccessibility === undefined) {
    return formatTreeWithBudget(formatted, keptNodes, maxChars, maxChars, maxCharsLabel);
  }
  const fullTree = formatted.join("\n");
  if (fullTree.length + serializedAccessibilityChars(rawAccessibility) <= maxChars) {
    return {
      tree: fullTree,
      nodes: keptNodes,
      truncated: isAccessibilityTruncated(rawAccessibility),
      accessibility: rawAccessibility,
    };
  }
  const treeShare = chooseTreeShare(rawAccessibility, maxChars);
  const treeResult = formatTreeWithBudget(
    formatted,
    keptNodes,
    treeShare,
    maxChars,
    maxCharsLabel,
  );
  const accessibility = fitAccessibilityReportToBudget(
    rawAccessibility,
    maxChars,
    treeResult.tree.length,
  );
  return {
    ...treeResult,
    truncated: treeResult.truncated || isAccessibilityTruncated(accessibility),
    accessibility,
  };
}

export function compactUiTree(
  xml: string,
  opts: CompactUiTreeOptions = {},
): CompactUiTree {
  const maxChars = opts.maxChars ?? DEFAULT_COMPACT_MAX_CHARS;
  assertUiTreeMaxChars(maxChars);
  const redact = opts.redact ?? ((line: string) => line);
  const maxCharsLabel = opts.maxCharsLabel ?? "maxChars";
  const hierarchy = parseUiHierarchy(xml);
  const lines = collectLines(hierarchy);
  const rawAccessibility =
    opts.accessibility === true
      ? analyzeUiHierarchyAccessibility(hierarchy, {
          density: opts.density,
          redact,
          maxFindings: opts.maxAccessibilityFindings ?? Number.POSITIVE_INFINITY,
        })
      : undefined;
  const base = {
    keptNodes: lines.length,
    totalNodes: hierarchy.nodeCount,
    ...(hierarchy.rotation === undefined ? {} : { rotation: hierarchy.rotation }),
  };
  if (lines.length === 0) {
    const tree =
      hierarchy.nodeCount === 0
        ? "[empty: the dump has no nodes]"
        : `[empty: none of the ${hierarchy.nodeCount} nodes has text, a ` +
          "label, a resource id or an action]";
    const accessibility =
      rawAccessibility === undefined
        ? undefined
        : fitAccessibilityReportToBudget(rawAccessibility, maxChars, tree.length);
    return {
      ...base,
      ...(accessibility === undefined ? {} : { accessibility }),
      tree,
      nodes: 0,
      truncated:
        accessibility !== undefined && isAccessibilityTruncated(accessibility),
      empty: true,
    };
  }
  const formatted = lines.map((line) =>
    redact(formatNode(line.node, line.depth, line.parentPackage, redact)),
  );
  const result = finalizeCompactWithAccessibility(
    formatted,
    lines.length,
    maxChars,
    maxCharsLabel,
    rawAccessibility,
  );
  return { ...base, ...result, empty: false };
}

/** Cut raw XML to `maxChars` and say so; the result is no longer valid XML. */
export function limitRawUiTree(
  xml: string,
  maxChars: number = DEFAULT_RAW_MAX_CHARS,
): { xml: string; truncated: boolean; totalChars: number } {
  assertUiTreeMaxChars(maxChars);
  if (xml.length <= maxChars) {
    return { xml, truncated: false, totalChars: xml.length };
  }
  return { xml: xml.slice(0, maxChars), truncated: true, totalChars: xml.length };
}

/** Parse `wm density`; an override wins over the physical density. */
export function parseWmDensity(output: string): number | null {
  const override = /Override density:\s*(\d+)/.exec(output);
  const physical = /Physical density:\s*(\d+)/.exec(output);
  const value = Number.parseInt((override ?? physical)?.[1] ?? "", 10);
  return Number.isInteger(value) && value > 0 ? value : null;
}
