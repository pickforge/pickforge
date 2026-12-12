import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { redactSecrets } from "@pickforge/lab-core";
import {
  ANDROID_A11Y_HEURISTIC_CHECKS,
  analyzeUiTreeAccessibility,
  compactUiTree,
  MIN_TOUCH_TARGET_DP,
  parseUiBounds,
  pxToDp,
  toAndroidAccessibilityEvidenceChecks,
} from "../src/index.js";

const fixtureDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "ui-tree",
);

function fixture(name: string): string {
  return fs.readFileSync(path.join(fixtureDir, `${name}.xml`), "utf8");
}

function hierarchy(body: string): string {
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${body}</hierarchy>`;
}

const ATF_CHECK_NAMES = [
  "TouchTargetSizeCheck",
  "SpeakableTextPresentCheck",
  "DuplicateSpeakableTextCheck",
  "TextContrastCheck",
  "ImageContrastCheck",
  "ClickableSpanCheck",
  "EditableContentDescCheck",
];

describe("Android UI tree accessibility heuristics (#358)", () => {
  it("covers inherited labels, nested clickables, and density conversion on fixture", () => {
    const xml = fixture("a11y-heuristics");

    // At 160dpi (1dp = 1px):
    // - row_shipping: 320x72px (320x72dp >= 48dp), inherits "Shipping address" -> OK
    // - banner_btn: 126x126px (126x126dp >= 48dp), inherits desc "Promotional offer" -> OK
    // - promo_code: 125x126px (125x126dp >= 48dp), own hint "Promo code" -> OK
    // - item_card: 420x160px (>= 48dp), inherits "Wireless headphones" -> OK
    // - remove_item (nested clickable): 36x36px (36x36dp < 48dp), whitespace text -> BOTH findings
    // - outer_wrapper (nested clickable parent): 420x160px (>= 48dp), only labeled child is nested clickable -> unlabeled
    // - pay_now (nested clickable child): 284x128px (>= 48dp), own text "Pay now" -> OK
    const at160 = analyzeUiTreeAccessibility(xml, { density: 160 });
    expect(at160.heuristic).toBe(true);
    expect(at160.density).toBe(160);
    expect(at160.clickableNodes).toBe(7);
    expect(at160.counts).toEqual({
      smallTouchTarget: 1,
      unlabeledClickable: 2,
      unmeasuredBounds: 0,
    });
    expect(at160.unknown).toEqual({
      clipping: "unknown",
      overlap: "unknown",
      contrast: "unknown",
    });

    const small160 = at160.findings.filter((f) => f.kind === "small-touch-target");
    expect(small160).toHaveLength(1);
    expect(small160[0]).toMatchObject({
      heuristic: true,
      check: ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget,
      widthPx: 36,
      heightPx: 36,
      widthDp: 36,
      heightDp: 36,
      minDp: MIN_TOUCH_TARGET_DP,
    });
    expect(small160[0]!.node).toContain("id=remove_item");

    const unlabeled160 = at160.findings.filter((f) => f.kind === "unlabeled-clickable");
    expect(unlabeled160.map((f) => f.node)).toEqual([
      expect.stringContaining("id=remove_item"),
      expect.stringContaining("id=outer_wrapper"),
    ]);

    // At 420dpi (48dp = 126px exactly):
    // - row_shipping: height 72px = 27.4dp < 48dp -> flagged!
    // - banner_btn: 126x126px = 48.0x48.0dp -> exact boundary, NOT flagged!
    // - promo_code: width 125px = 47.6dp < 48dp -> flagged!
    // - remove_item: 36x36px = 13.7x13.7dp < 48dp -> flagged!
    // - item_card (420x160), outer_wrapper (420x160), pay_now (284x128) -> all >= 126px -> OK
    const at420 = analyzeUiTreeAccessibility(xml, { density: 420 });
    expect(at420.counts).toEqual({
      smallTouchTarget: 3,
      unlabeledClickable: 2,
      unmeasuredBounds: 0,
    });
    const small420Ids = at420.findings
      .filter((f) => f.kind === "small-touch-target")
      .map((f) => f.node);
    expect(small420Ids).toEqual([
      expect.stringContaining("id=row_shipping"),
      expect.stringContaining("id=promo_code"),
      expect.stringContaining("id=remove_item"),
    ]);
    expect(small420Ids.join("\n")).not.toContain("id=banner_btn");
    expect(small420Ids.join("\n")).not.toContain("id=pay_now");
  });

  it("uses exact dp boundary math across standard Android densities", () => {
    const densities: Array<[number, number]> = [
      [160, 48],
      [240, 72],
      [320, 96],
      [420, 126],
      [440, 132],
      [480, 144],
    ];
    for (const [density, exactPx] of densities) {
      const xml = hierarchy(
        `<node class="android.widget.Button" text="Exact" clickable="true" bounds="[0,0][${exactPx},${exactPx}]" />` +
          `<node class="android.widget.Button" text="OneUnder" clickable="true" bounds="[0,200][${exactPx - 1},${200 + exactPx}]" />`,
      );
      const report = analyzeUiTreeAccessibility(xml, { density });
      expect(report.counts.smallTouchTarget).toBe(1);
      expect(report.findings[0]!.node).toContain('"OneUnder"');
      expect(pxToDp(exactPx, density)).toBe(48);
    }
  });

  it("never reuses ATF check names and always reports clipping, overlap, and contrast as unknown", () => {
    const report = analyzeUiTreeAccessibility(fixture("a11y-heuristics"), {
      density: 420,
    });
    const serialized = JSON.stringify(report);
    for (const atfName of ATF_CHECK_NAMES) {
      expect(serialized).not.toContain(atfName);
    }
    for (const finding of report.findings) {
      expect(finding.heuristic).toBe(true);
      expect(finding.check.startsWith("heuristic:")).toBe(true);
    }
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c]));
    expect(byName[ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget]?.status).toBe("failed");
    expect(byName[ANDROID_A11Y_HEURISTIC_CHECKS.unlabeledClickable]?.status).toBe("failed");
    expect(byName[ANDROID_A11Y_HEURISTIC_CHECKS.clipping]?.status).toBe("unknown");
    expect(byName[ANDROID_A11Y_HEURISTIC_CHECKS.overlap]?.status).toBe("unknown");
    expect(byName[ANDROID_A11Y_HEURISTIC_CHECKS.contrast]?.status).toBe("unknown");
  });

  it("reports unknown (never passed) when density, dump nodes, or bounds are missing", () => {
    const noDensity = analyzeUiTreeAccessibility(fixture("a11y-heuristics"), {
      density: null,
    });
    expect(noDensity.density).toBeNull();
    expect(noDensity.counts.smallTouchTarget).toBe(0);
    expect(noDensity.counts.unlabeledClickable).toBe(2);
    const smallCheck = noDensity.checks.find(
      (c) => c.name === ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget,
    );
    expect(smallCheck?.status).toBe("unknown");

    const emptyDump = analyzeUiTreeAccessibility(hierarchy(""), { density: 420 });
    expect(emptyDump.checks.every((c) => c.status === "unknown")).toBe(true);

    const missingBounds = analyzeUiTreeAccessibility(
      hierarchy('<node class="android.widget.Button" text="OK" clickable="true" />'),
      { density: 160 },
    );
    expect(missingBounds.counts.unmeasuredBounds).toBe(1);
    expect(
      missingBounds.checks.find(
        (c) => c.name === ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget,
      )?.status,
    ).toBe("unknown");
    expect(
      missingBounds.checks.find(
        (c) => c.name === ANDROID_A11Y_HEURISTIC_CHECKS.unlabeledClickable,
      )?.status,
    ).toBe("passed");
  });

  it("integrates with compactUiTree, redacts secrets, caps findings, and formats #352 checks", () => {
    const token = `ghp_${"Z".repeat(36)}`;
    const xml = hierarchy(
      `<node class="android.widget.Button" text="token=${token}" clickable="true" bounds=" [0,0][20,20] " />` +
        `<node class="android.widget.ImageButton" clickable="true" bounds="token=${token}" />`,
    );
    const compact = compactUiTree(xml, {
      density: 160,
      accessibility: true,
      maxAccessibilityFindings: 5,
      redact: redactSecrets,
    });
    expect(compact.accessibility).toBeDefined();
    expect(compact.accessibility!.totalFindings).toBe(2);
    expect(compact.accessibility!.findings[0]!.bounds).toBe("[0,0][20,20]");
    expect(compact.accessibility!.findings[1]!.kind).toBe("unlabeled-clickable");
    expect(compact.accessibility!.findings[1]!.bounds).toBeUndefined();
    expect(compact.tree).not.toContain(token);
    expect(compact.tree).toContain("[0,0][20,20]");
    expect(compact.tree).not.toContain(`bounds="token=`);
    expect(JSON.stringify(compact.accessibility)).not.toContain(token);
    expect(JSON.stringify(compact.accessibility)).toContain("[REDACTED]");

    // Malformed bounds carrying arbitrary private text are omitted from BOTH tree and findings.
    const privateBounds = compactUiTree(
      hierarchy(
        '<node class="android.widget.ImageButton" clickable="true" bounds="PRIVATE_BOUND_VALUE" />',
      ),
      { density: 160, accessibility: true },
    );
    expect(privateBounds.tree).not.toContain("PRIVATE_BOUND_VALUE");
    expect(JSON.stringify(privateBounds.accessibility)).not.toContain("PRIVATE_BOUND_VALUE");

    // Budget reservation uses the final notice so raising maxChars around the checks threshold
    // never drops checks while simultaneously shrinking the tree.
    const manyButtons = hierarchy(
      Array.from(
        { length: 100 },
        (_, i) =>
          `<node class="android.widget.ImageButton" resource-id="a.b:id/b_${i}" package="a.b" clickable="true" bounds="[0,${i * 20}][20,${i * 20 + 20}]" />`,
      ).join(""),
    );
    let prevOmittedChecksNodes = 0;
    for (const maxChars of [1_000, 1_487, 1_488, 1_550, 1_650, 2_500]) {
      const res = compactUiTree(manyButtons, {
        density: 160,
        accessibility: true,
        maxChars,
      });
      const a11yChars = JSON.stringify({ accessibility: res.accessibility }, null, 2).length;
      expect(a11yChars + res.tree.length).toBeLessThanOrEqual(maxChars);
      if (res.accessibility!.truncatedChecks === true) {
        expect(res.nodes).toBeGreaterThanOrEqual(prevOmittedChecksNodes);
        prevOmittedChecksNodes = res.nodes;
      } else {
        expect(res.accessibility!.checks).toHaveLength(5);
      }
    }

    const capped = compactUiTree(
      hierarchy(
        `<node class="android.widget.Button" text="token=${token}" clickable="true" bounds="[0,0][20,20]" />` +
          `<node class="android.widget.ImageButton" clickable="true" bounds="[0,30][20,50]" />`,
      ),
      {
        density: 160,
        accessibility: true,
        maxAccessibilityFindings: 2,
        redact: redactSecrets,
      },
    );
    expect(capped.accessibility!.totalFindings).toBe(3);
    expect(capped.accessibility!.findings).toHaveLength(2);
    expect(capped.accessibility!.truncatedFindings).toBe(true);

    const checks = toAndroidAccessibilityEvidenceChecks(compact.accessibility!, {
      step: "login-form",
    });
    expect(checks).toHaveLength(5);
    expect(checks.every((c) => c.step === "login-form")).toBe(true);
    expect(() =>
      toAndroidAccessibilityEvidenceChecks(compact.accessibility!, { step: "bad\tstep" }),
    ).toThrow(/Invalid evidence step label/);
    expect(() =>
      toAndroidAccessibilityEvidenceChecks(compact.accessibility!, { step: "bad\tstep" }),
    ).toThrow(/Invalid evidence step label/);
  });

  it("handles real captured fixtures (settings, flutter, compose) and rejects invalid bounds", () => {
    expect(parseUiBounds(undefined)).toBeNull();
    expect(parseUiBounds("[20,20][10,30]")).toBeNull();
    expect(parseUiBounds("not-bounds")).toBeNull();
    expect(parseUiBounds("[-4,10][44,58]")).toEqual({
      left: -4,
      top: 10,
      right: 44,
      bottom: 58,
      widthPx: 48,
      heightPx: 48,
    });

    const settings = analyzeUiTreeAccessibility(fixture("settings"), { density: 160 });
    // Only the partially scrolled bottom row [0,628][320,640] (12dp tall, text below fold) flags.
    expect(settings.counts).toEqual({
      smallTouchTarget: 1,
      unlabeledClickable: 1,
      unmeasuredBounds: 0,
    });
    expect(settings.findings.every((f) => f.bounds === "[0,628][320,640]")).toBe(true);

    const flutter = analyzeUiTreeAccessibility(fixture("flutter"), { density: 160 });
    expect(flutter.counts).toEqual({
      smallTouchTarget: 1,
      unlabeledClickable: 0,
      unmeasuredBounds: 0,
    });

    const compose = analyzeUiTreeAccessibility(fixture("compose"), { density: 160 });
    // Unmerged Compose switch [252,168][304,216] has no own or descendant label.
    expect(compose.counts).toEqual({
      smallTouchTarget: 0,
      unlabeledClickable: 1,
      unmeasuredBounds: 0,
    });
    expect(compose.findings[0]!.bounds).toBe("[252,168][304,216]");
    expect(compose.unknown).toEqual({
      clipping: "unknown",
      overlap: "unknown",
      contrast: "unknown",
    });
  });
});
