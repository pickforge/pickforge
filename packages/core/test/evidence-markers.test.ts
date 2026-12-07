import { describe, expect, it } from "vitest";
import {
  GLYPH_COLOR,
  GLYPH_DASH,
  GLYPH_HALO_COLOR,
  GLYPH_HALO_WIDTH,
  GLYPH_STROKE_WIDTH,
  renderEvidenceHtml,
  reportContentSecurityPolicy,
  type EvidenceAction,
  type EvidenceRecord,
  type RunManifest,
} from "../src/index.js";

const BEFORE = "screenshots/click-before.png";
const AFTER = "screenshots/click-after.png";

function manifest(): RunManifest {
  return {
    runId: "20261003-120000-markers", slug: "markers", createdAt: "2026-10-03T12:00:00.000Z",
    status: "completed", artifacts: [], evidenceVersion: 1, actionLog: "actions.jsonl",
  };
}

function pointer(overrides: Partial<EvidenceAction> = {}): EvidenceAction {
  return {
    actionId: "act-1", source: "mcp", tool: "desktop_click", startedAt: "2026-10-03T12:00:00.000Z", status: "ok",
    inputState: "completed", target: { x: 640, y: 400, coordinateSpace: "xvfb-root" }, artifacts: [BEFORE, AFTER],
    captures: [
      { path: BEFORE, phase: "before", width: 1280, height: 800 },
      { path: AFTER, phase: "after", width: 1280, height: 800 },
    ],
    ...overrides,
  };
}

type Size = { width: number; height: number };
const SCREEN: Size = { width: 1280, height: 800 };

function artifactPaths(records: readonly EvidenceRecord[]): string[] {
  return records.flatMap((record) => ("artifacts" in record ? record.artifacts ?? [] : []));
}

function sizes(paths: readonly string[], size: Size = SCREEN): Map<string, Size> {
  return new Map(paths.map((relative) => [relative, size]));
}

function render(records: readonly EvidenceRecord[], size: Size = SCREEN): string {
  const paths = artifactPaths(records);
  return renderEvidenceHtml(manifest(), records, new Set(paths), undefined, sizes(paths, size));
}

function renderUnsized(records: readonly EvidenceRecord[]): string {
  return renderEvidenceHtml(manifest(), records, new Set(artifactPaths(records)));
}

function count(html: string, text: string): number {
  return html.split(text).length - 1;
}

function scriptOf(html: string): string {
  return /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
}

function cspOf(html: string): string {
  return /content="([^"]*)"/.exec(html)![1]!;
}

function unmarked(record: EvidenceAction): EvidenceAction {
  const { captures: _captures, inputState: _inputState, ...rest } = record;
  return rest;
}

const SVG = 'aria-hidden="true" focusable="false"';
const RING = '<circle class="s" r="7"/>';

function anchored(x: string, y: string, side: number, body: string): string {
  const half = side / 2;
  return `<svg class="pointer glyph glyph-at" style="--x:${x};--y:${y}" width="${side}" height="${side}" viewBox="-${half} -${half} ${side} ${side}" ${SVG}>${body}</svg>`;
}

const CENTRE_RING = anchored("50.0391%", "50.0625%", 18, '<circle class="h" r="7"/><circle class="s" r="7"/>');
const CENTRE_DOT = anchored("50.0391%", "50.0625%", 10, '<circle class="hf" r="3"/><circle class="f" r="3"/>');

/** One record per kind, each with its own before and after captures. */
function everyKind(): EvidenceAction[] {
  const kinds: Array<[string, Record<string, unknown>]> = [
    ["desktop_click", { x: 100, y: 120 }],
    ["desktop_double_click", { x: 300, y: 220 }],
    ["desktop_drag", { fromX: 10, fromY: 20, x: 700, y: 500 }],
    ["desktop_scroll", { x: 900, y: 600, wheelX: -1, wheelY: 3 }],
    ["desktop_type", { length: 9, inputType: "text", focus: { x: -40, y: 100, width: 600, height: 400 } }],
  ];
  return kinds.map(([tool, target], index) => pointer({
    actionId: `act-${index}`, tool, startedAt: `2026-10-03T12:00:0${index}.000Z`,
    target: { ...target, coordinateSpace: "xvfb-root" },
    artifacts: [`screenshots/k${index}-before.png`, `screenshots/k${index}-after.png`],
    captures: [
      { path: `screenshots/k${index}-before.png`, phase: "before", width: 1280, height: 800 },
      { path: `screenshots/k${index}-after.png`, phase: "after", width: 1280, height: 800 },
    ],
  }));
}

describe("evidence report pointer markers", () => {
  it("rings a completed click on its linked before and after captures", () => {
    const html = render([pointer()]);
    // Each capture appears in the gallery and in its inspect view.
    expect(count(html, CENTRE_RING)).toBe(4);
    // Only the after capture shows the result dot, in the gallery and in its inspect view.
    expect(count(html, CENTRE_DOT)).toBe(2);
    expect(html).toContain(`<img src="${AFTER}" alt="Capture for step 1, mcp / desktop_click" loading="lazy">${CENTRE_RING}${CENTRE_DOT}</span>`);
    expect(count(html, '<span class="image-frame" style="--w:1280;--h:800">')).toBe(4);
    expect(count(html, '<span class="stage framed">')).toBe(2);
    expect(count(html, '<div class="inspect-stage framed">')).toBe(2);
    expect(html).toContain(`<span class="image-frame" style="--w:1280;--h:800"><img src="${BEFORE}"`);
    expect(count(html, '<span class="mono">Pointer: click at 640, 400 · before · completed</span>')).toBe(1);
    expect(count(html, '<span class="mono">Pointer: click at 640, 400 · after · completed</span>')).toBe(1);
    expect(count(html, '<span class="pointer-note">Pointer: click at 640, 400 · before · completed</span>')).toBe(1);
    expect(html).not.toContain('glyph glyph-area"');
    expect(html).not.toContain("image-frame attempted");
  });

  it("only marks the captures the action links to", () => {
    const html = render([pointer({ captures: [{ path: AFTER, phase: "after", width: 1280, height: 800 }] })]);
    expect(html).toContain(`<span class="stage"><img src="${BEFORE}"`);
    expect(html).toContain(`<span class="stage framed"><span class="image-frame" style="--w:1280;--h:800"><img src="${AFTER}"`);
    expect(count(html, RING)).toBe(2);
  });

  it.each<[string, Partial<EvidenceAction>]>([
    ["a missing coordinate space", { target: { x: 640, y: 400 } }],
    ["typing into a window outside the capture", { tool: "desktop_type", target: { focus: { x: 1280, y: 0, width: 10, height: 10 }, coordinateSpace: "xvfb-root" } }],
  ])("renders %s exactly as an unmarked record", (_label, change) => {
    const record = pointer(change);
    const html = render([record]);
    expect(html).toBe(render([unmarked(record)]));
    for (const text of ['class="pointer', "Pointer:", 'id="markers"', "image-frame", "framed", "container-type"]) {
      expect(html).not.toContain(text);
    }
  });

  it("renders unmarked without the actual PNG sizes", () => {
    const html = renderUnsized([pointer()]);
    expect(html).toBe(renderUnsized([unmarked(pointer())]));
    expect(html).not.toContain('class="pointer');
    const partial = renderEvidenceHtml(manifest(), [pointer()], new Set([BEFORE, AFTER]), undefined, sizes([AFTER]));
    expect(count(partial, RING)).toBe(2);
    expect(partial).toContain(`<span class="stage"><img src="${BEFORE}"`);
  });

  it("keeps the CSP, the pinned script, determinism and escaping", () => {
    const records = everyKind();
    const html = render(records);
    expect(html).toBe(render(records));
    expect(cspOf(html)).toBe(reportContentSecurityPolicy());
    expect(scriptOf(html)).toBe(scriptOf(render([])));
    expect(count(html, "<script")).toBe(1);
    expect(html).not.toMatch(/https?:|url\(/);
    // Labels name only the kind and coordinates, so a hostile tool name never gets one.
    const hostile = render([pointer({ tool: 'desktop_<img src=x onerror=alert(1)>' })]);
    expect(hostile).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(hostile).not.toContain("<img src=x");
    expect(hostile).not.toContain('class="pointer');
  });
});

describe("evidence report glyph parts", () => {
  it("styles parts with the shared glyph constants and clips them to the image", () => {
    const html = render([pointer()]);
    expect(html).toContain(`.glyph .h{stroke:${GLYPH_HALO_COLOR};stroke-width:${GLYPH_HALO_WIDTH}px}`);
    expect(html).toContain(`.glyph .s{stroke:${GLYPH_COLOR};stroke-width:${GLYPH_STROKE_WIDTH}px}`);
    expect(html).toContain(`.glyph .d{stroke-dasharray:${GLYPH_DASH[0]} ${GLYPH_DASH[1]};stroke-linecap:butt}`);
    expect(html).toContain(`.glyph .hf{fill:${GLYPH_HALO_COLOR};stroke:${GLYPH_HALO_COLOR};stroke-width:${GLYPH_HALO_WIDTH - GLYPH_STROKE_WIDTH}px;stroke-linejoin:round}`);
    expect(html).toContain(`.glyph .f{fill:${GLYPH_COLOR}}`);
    expect(html).toContain(".glyph-area *{vector-effect:non-scaling-stroke}");
    expect(html).toContain(".image-frame{position:relative;display:block;flex:none;overflow:hidden;");
    expect(html).toContain("#markers:not(:checked)~.shell .pointer,#markers:not(:checked)~.inspect .pointer{display:none}");
  });

  it("anchors parts within 0.05 image px of the recorded points", () => {
    const sizes: Size[] = [{ width: 1280, height: 800 }, { width: 1366, height: 768 }, { width: 333, height: 777 }];
    for (const size of sizes) {
      for (const [x, y] of [[0, 0], [size.width - 1, size.height - 1], [Math.floor(size.width / 3), Math.floor(size.height * 2 / 3)]]) {
        const html = render([pointer({
          tool: "desktop_drag", target: { fromX: size.width - 1 - x, fromY: y, x, y, coordinateSpace: "xvfb-root" },
          captures: [{ path: BEFORE, phase: "before", width: size.width, height: size.height }],
        })], size);
        const anchors = [...html.matchAll(/--x:([\d.]+)%;--y:([\d.]+)%/g)].map((match) => [
          Number(match[1]) / 100 * size.width, Number(match[2]) / 100 * size.height,
        ]);
        expect(anchors.length).toBe(4);
        const [from, to] = [[size.width - 1 - x + 0.5, y + 0.5], [x + 0.5, y + 0.5]];
        for (const [index, point] of [[0, from], [1, to], [2, from], [3, to]] as const) {
          expect(Math.abs(anchors[index]![0]! - point[0]!)).toBeLessThan(0.05);
          expect(Math.abs(anchors[index]![1]! - point[1]!)).toBeLessThan(0.05);
        }
        expect(html).toContain(`x1="${from[0]}" y1="${from[1]}" x2="${to[0]}" y2="${to[1]}"`);
      }
    }
  });
});
