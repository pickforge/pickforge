import { createHash } from "node:crypto";
import fs from "node:fs";
import { expect, it } from "vitest";
import { legacyKeysyms } from "../src/x11-legacy-keysyms.js";
import { bindingSymbols, codepointToKeysym, keysymToCodepoint } from "../src/x11-keysyms.js";
import { parseXkbMap, usableCodepoints, type Keyboard, type KeyType } from "../src/x11-keymap.js";
import { planBindings } from "../src/x11-prebind.js";
import { FakeXServer } from "./x11-fixture.js";

it("matches every legacy entry extracted from the pinned public-domain source", () => {
  const extracted = fs.readFileSync(new URL("./fixtures/keysym-utf.txt", import.meta.url), "utf8");
  expect(createHash("sha256").update(extracted).digest("hex")).toBe("42fb8f09fc9856517ce2fca52138bbba0a59d8f6870b16dba9f557f03a7b07f2");
  const pairs = extracted.trim().split("\n").map((line) => line.split(" ").map((n) => Number.parseInt(n, 16)));
  expect(pairs).toHaveLength(763);
  expect(legacyKeysyms.size).toBe(763);
  let previous = 0;
  for (const [symbol, cp] of pairs) {
    expect(symbol!).toBeGreaterThan(previous);
    expect(cp!).toBeGreaterThan(0);
    expect(cp!).toBeLessThan(0x10000);
    expect(keysymToCodepoint(symbol!)).toBe(cp);
    previous = symbol!;
  }
});

// Published X11/keysymdef.h constants, not derived from our conversion helper.
it.each([[0xff80, 32], [0xff09, 9], [0x0101f600, 0x1f600]])("converts published symbol %i", (symbol, cp) => {
  expect(keysymToCodepoint(symbol!)).toBe(cp);
});

it("rejects invalid direct Unicode and preserves literal decomposed text", () => {
  expect(keysymToCodepoint(0x0100d800)).toBe(0);
  expect(keysymToCodepoint(0x01110000)).toBe(0);
  expect(keysymToCodepoint(0)).toBe(0);
  expect(bindingSymbols(new Set([0x61, 0x301]))).toEqual([[0x61, 0x41], [0x01000301, 0x01000301]]);
  expect(bindingSymbols(new Set([0xe1, 0xc1]))).toEqual([[0xe1, 0xc1]]);
  expect(codepointToKeysym(10)).toBe(0xff0a);
  expect(bindingSymbols(new Set([0x1c5, 0x1c6, 0x1c4]))).toEqual([[0x010001c5, 0x010001c5], [0x010001c6, 0x010001c4]]);
});

function keyboard(type: KeyType, symbols: number[]): Keyboard {
  return {
    min: 8, max: 10, modifiers: new Map(), modifierMask: 1, types: [type],
    rows: [[], symbols, [0xffe1]],
    keys: [{ code: 8, types: [], groups: [] }, { code: 9, types: [0], groups: [symbols] }, { code: 10, types: [0], groups: [[0xffe1]] }],
  };
}

function twoGroups(): Keyboard {
  const fixture = new FakeXServer("unused-no-socket-started");
  fixture.rows.set(150, [0x61, 0x41, 0x7e1, 0x7c1]);
  return { min: 8, max: 255, rows: Array.from({ length: 248 }, (_, i) => fixture.rows.get(i + 8) ?? []), modifiers: new Map([[200, 1]]), modifierMask: 1, ...parseXkbMap(fixture.xkbReply(), 8, 255) };
}

it("compares group-zero translation with the enumerated group symbol", () => {
  const map = twoGroups();
  expect(usableCodepoints(map, "2016").has(0x3b1)).toBe(true);
  expect(usableCodepoints(map, "2026").has(0x3b1)).toBe(false);
  expect(usableCodepoints(map, "2026").has(0x391)).toBe(true); // Explicit Shift entry survives.
  expect(planBindings(map, [[0x010003b1, 0x010003b1]], "2026")).toEqual([{ code: 255, symbols: [0x010003b1, 0x010003b1] }]);
});

it("does not mistake an unreachable level for an available character", () => {
  const map = keyboard({ mask: 1, levels: 2, entries: [] }, [0xe1, 0xe9]);
  expect(usableCodepoints(map, "2016").has(0xe9)).toBe(false);
  expect(usableCodepoints(map, "2026").has(0xe9)).toBe(false);
});

it("honors the newer zero-modifier translation rule and last-entry exclusion", () => {
  const map = keyboard({ mask: 1, levels: 2, entries: [{ active: true, mask: 0, level: 1 }] }, [0xe1, 0xe9]);
  // Zero modifiers explicitly select level two, so level one is unreachable.
  expect(usableCodepoints(map, "2026")).toEqual(new Set([0xe9]));
  map.keys.pop();
  expect(usableCodepoints(map, "2016")).toEqual(new Set([0xe9]));
  expect(usableCodepoints(map, "2026")).toEqual(new Set());
});

it("accounts for explicit server case expansion and the newer Latin shift override", () => {
  const map = keyboard({ mask: 1, levels: 2, entries: [{ active: true, mask: 1, level: 1 }] }, [0xe1, 0xc1]);
  expect(usableCodepoints(map, "2026")).toEqual(new Set([0xe1, 0xc1]));
  expect(planBindings(map, [[0xe1, 0xc1]], "2026")).toEqual([]);
});

