/**
 * Shared XML parsing and node helpers for `uiautomator dump` hierarchies.
 */

export interface UiNode {
  attrs: Record<string, string>;
  children: UiNode[];
}

export interface UiHierarchy {
  rotation?: number;
  roots: UiNode[];
  nodeCount: number;
}

export interface UiBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  widthPx: number;
  heightPx: number;
}

const TAG_RE = /<(\/?)(hierarchy|node)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
const ATTR_RE = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const BOUNDS_RE = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

/** Parse a uiautomator bounds string `[left,top][right,bottom]` into pixel dimensions. */
export function parseUiBounds(raw: string | undefined): UiBounds | null {
  if (raw === undefined) return null;
  const match = BOUNDS_RE.exec(raw.trim());
  if (match === null) return null;
  const left = Number.parseInt(match[1]!, 10);
  const top = Number.parseInt(match[2]!, 10);
  const right = Number.parseInt(match[3]!, 10);
  const bottom = Number.parseInt(match[4]!, 10);
  if (![left, top, right, bottom].every(Number.isSafeInteger)) return null;
  const widthPx = right - left;
  const heightPx = bottom - top;
  if (!Number.isSafeInteger(widthPx) || !Number.isSafeInteger(heightPx)) return null;
  if (widthPx < 0 || heightPx < 0) return null;
  return { left, top, right, bottom, widthPx, heightPx };
}

/** Format parsed bounds into canonical `[left,top][right,bottom]` notation. */
export function formatUiBounds(bounds: UiBounds): string {
  return `[${bounds.left},${bounds.top}][${bounds.right},${bounds.bottom}]`;
}

const CONTENT_ATTRS = ["text", "content-desc", "resource-id"];
const ACTION_FLAGS = ["clickable", "long-clickable", "scrollable", "checkable"];
const GENERIC_CONTAINER_CLASSES = new Set(["View", "ViewGroup"]);
const FOLDABLE_ROLE_CLASSES = new Set([
  "Button",
  "ImageButton",
  "CheckBox",
  "RadioButton",
  "Switch",
  "ToggleButton",
  "Spinner",
  "SeekBar",
  "ImageView",
]);

function decodeEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (match, entity: string) => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default: {
          const code = entity.startsWith("#x")
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : match;
        }
      }
    },
  );
}

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of source.matchAll(ATTR_RE)) {
    attrs[match[1]] = decodeEntities(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

function hierarchyRotation(attrSource: string): number | undefined {
  const value = Number.parseInt(parseAttrs(attrSource).rotation ?? "", 10);
  return Number.isInteger(value) ? value : undefined;
}

/** Parse the flat XML that `uiautomator dump` writes. */
export function parseUiHierarchy(xml: string): UiHierarchy {
  const roots: UiNode[] = [];
  const stack: UiNode[] = [];
  let rotation: number | undefined;
  let nodeCount = 0;
  for (const match of xml.matchAll(TAG_RE)) {
    const [, closing, tag, attrSource, selfClosing] = match;
    if (tag === "hierarchy") {
      if (closing === "") rotation = hierarchyRotation(attrSource);
      continue;
    }
    if (closing === "/") {
      stack.pop();
      continue;
    }
    const node: UiNode = { attrs: parseAttrs(attrSource), children: [] };
    nodeCount += 1;
    (stack.at(-1)?.children ?? roots).push(node);
    if (selfClosing === "") stack.push(node);
  }
  return { rotation, roots, nodeCount };
}

export function flag(node: UiNode, name: string): boolean {
  return node.attrs[name] === "true";
}

export function isEditable(node: UiNode): boolean {
  return (node.attrs.class ?? "").endsWith("EditText");
}

function hasContent(node: UiNode): boolean {
  return CONTENT_ATTRS.some((name) => (node.attrs[name] ?? "") !== "");
}

function isActionable(node: UiNode): boolean {
  return ACTION_FLAGS.some((name) => flag(node, name)) || isEditable(node);
}

export function keepUiNode(node: UiNode): boolean {
  return hasContent(node) || isActionable(node);
}

export function shortClass(className: string | undefined): string {
  if (className === undefined || className === "") {
    return "node";
  }
  return className.slice(className.lastIndexOf(".") + 1) || className;
}

export function shortId(id: string, packageName: string | undefined): string {
  const prefix = `${packageName ?? ""}:id/`;
  return packageName !== undefined && id.startsWith(prefix)
    ? id.slice(prefix.length)
    : id;
}

function isFoldableRoleChild(parent: UiNode, child: UiNode): boolean {
  if (keepUiNode(child) || child.children.length > 0 || (child.attrs.hint ?? "") !== "") {
    return false;
  }
  const role = shortClass(child.attrs.class);
  if (!FOLDABLE_ROLE_CLASSES.has(role)) return false;
  const parentBounds = parent.attrs.bounds;
  const childBounds = child.attrs.bounds;
  if (parentBounds !== undefined && childBounds !== undefined && parentBounds !== childBounds) {
    return false;
  }
  return true;
}

/**
 * In Jetpack Compose, a clickable container (`android.view.View`) can hold an
 * unlabeled, non-clickable leaf child carrying the semantic role (such as
 * `android.widget.Button`) with the same bounds (#387). Fold an unambiguous
 * role child onto the container so the role is preserved in the compact tree.
 */
export function effectiveClass(node: UiNode): string {
  const own = shortClass(node.attrs.class);
  if (!GENERIC_CONTAINER_CLASSES.has(own) || !flag(node, "clickable")) {
    return own;
  }
  let folded: string | undefined;
  for (const child of node.children) {
    if (!isFoldableRoleChild(node, child)) continue;
    const role = shortClass(child.attrs.class);
    if (folded !== undefined && folded !== role) return own;
    folded = role;
  }
  return folded ?? own;
}
