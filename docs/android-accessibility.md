# Android Accessibility Heuristics

Pickforge's compact Android UI tree (`android_get_ui_tree` / `compactUiTree` / `analyzeUiTreeAccessibility`) runs two lightweight **heuristic** checks over a `uiautomator dump` hierarchy so agents spot common tap-target and labeling defects while inspecting a screen.

## What Pickforge checks (heuristic only)

| Check name | What it flags | When it reports `unknown` |
| --- | --- | --- |
| `heuristic:android-small-touch-target` | Any `clickable="true"` node whose width or height is smaller than `48dp` using `dp = px * 160 / density`. | Screen density (`wm density`) is unavailable, the UI dump has no nodes, or clickable nodes lack parseable bounds and no smaller target was already found. |
| `heuristic:android-unlabeled-clickable` | Any `clickable="true"` node with no non-empty `text`, `content-desc`, or `hint` on itself or on its non-clickable descendants. Nested clickable descendants are checked independently and do not lend labels to an outer clickable container. | The UI dump has no nodes. |

Findings are always marked `heuristic: true` and use Pickforge's `heuristic:android-*` check names. They never reuse Google's Accessibility Test Framework (ATF) check names.

## What Pickforge cannot check (`unknown`)

A `uiautomator` XML dump does not expose rendered pixels, font metrics, clipping regions, or z-order occlusion reliably. Pickforge never reports these checks as passing; it always reports them as `unknown`:

- `heuristic:android-clipping` (`unknown`): text truncation and view clipping require visual review or instrumentation.
- `heuristic:android-overlap` (`unknown`): visual overlap or occlusion requires visual review or instrumentation.
- `heuristic:android-contrast` (`unknown`): foreground/background color contrast cannot be computed from a UI tree alone.

## Full accessibility coverage: use Google's Accessibility Test Framework (ATF)

Pickforge's UI-tree heuristics are an early signal during agent exploration, not an authoritative accessibility audit. For full native Android accessibility coverage — including contrast, touch-target evaluation against actual view hierarchies, traversal order, duplicate descriptions, and editable labels — run **Google's Accessibility Test Framework (ATF)** inside instrumentation tests (for example, `AccessibilityChecks.enable()` in Espresso, Compose testing integration, or Android Accessibility Scanner on device).

> **Note on axe (`axe-core` / DevTools axe):** axe covers **web content only** (HTML/DOM pages and WebViews). It does not inspect native Android Views, Jetpack Compose semantics, or Flutter Android semantics trees. Use ATF for native Android coverage and axe for web content.

## Recording heuristic checks in evidence (`#352`)

`analyzeUiTreeAccessibility` and `compactUiTree(..., { accessibility: true })` emit a `checks` array compatible with Pickforge's schema v4 evidence `checks` entries (`name`, `status` in `passed` | `failed` | `unknown`, `summary`, optional `step`):

```ts
import {
  analyzeUiTreeAccessibility,
  toAndroidAccessibilityEvidenceChecks,
} from "@pickforge/lab-android";

const report = analyzeUiTreeAccessibility(xml, { density: 420 });
const checks = toAndroidAccessibilityEvidenceChecks(report, { step: "checkout" });
```

Pass those entries directly into the `checks` array of an evidence document; `heuristic:android-clipping`, `heuristic:android-overlap`, and `heuristic:android-contrast` stay recorded as `"unknown"` in both `evidence.json` and `report.md`.
