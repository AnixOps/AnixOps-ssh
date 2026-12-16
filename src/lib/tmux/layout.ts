/* tmux layout strings, e.g. `bb62,159x48,0,0{79x48,0,0,79,79x48,80,0[79x24,80,0,80,79x23,80,25,81]}`:
   a four hex digit checksum, a comma, then a tree. A leaf is
   `WxH,x,y,paneNumber`; a node is `WxH,x,y` followed by `{a,b}` (side by side)
   or `[a,b]` (stacked). Untrusted input: bounded in length, depth and width. */

import { clampRatio, type PaneNode } from "../panes";

export const MAX_LAYOUT_LENGTH = 8192;
export const MAX_LAYOUT_DEPTH = 24;
export const MAX_LAYOUT_CHILDREN = 64;
export const MAX_CELLS = 10_000;

export interface LayoutCell {
  cols: number;
  rows: number;
  x: number;
  y: number;
  /** "%3" for a pane; null for a node that splits. */
  pane: string | null;
  /** "row": children side by side ({}); "col": stacked ([]). */
  axis: "row" | "col" | null;
  children: LayoutCell[];
}

/** tmux's layout checksum (layout_checksum in layout-custom.c). */
export function layoutChecksum(body: string): number {
  let csum = 0;
  for (let i = 0; i < body.length; i += 1) {
    csum = (csum >> 1) + ((csum & 1) << 15);
    csum = (csum + body.charCodeAt(i)) & 0xffff;
  }
  return csum;
}

export function withChecksum(body: string): string {
  return `${layoutChecksum(body).toString(16).padStart(4, "0")},${body}`;
}

class Reader {
  at = 0;
  constructor(readonly text: string) {}
  peek(): string {
    return this.text[this.at] ?? "";
  }
  number(): number {
    const start = this.at;
    while (this.at < this.text.length && this.text[this.at] >= "0" && this.text[this.at] <= "9") this.at += 1;
    if (this.at === start || this.at - start > 6) throw new Error("number");
    return Number(this.text.slice(start, this.at));
  }
  expect(ch: string): void {
    if (this.text[this.at] !== ch) throw new Error(`expected ${ch}`);
    this.at += 1;
  }
}

function cell(r: Reader, depth: number): LayoutCell {
  if (depth > MAX_LAYOUT_DEPTH) throw new Error("depth");
  const cols = r.number();
  r.expect("x");
  const rows = r.number();
  r.expect(",");
  const x = r.number();
  r.expect(",");
  const y = r.number();
  if (cols > MAX_CELLS || rows > MAX_CELLS || cols < 1 || rows < 1) throw new Error("size");
  const open = r.peek();
  if (open === "{" || open === "[") {
    const close = open === "{" ? "}" : "]";
    r.at += 1;
    const children: LayoutCell[] = [];
    for (;;) {
      children.push(cell(r, depth + 1));
      if (children.length > MAX_LAYOUT_CHILDREN) throw new Error("width");
      if (r.peek() === ",") {
        r.at += 1;
        continue;
      }
      r.expect(close);
      break;
    }
    if (children.length < 2) throw new Error("one child");
    return { cols, rows, x, y, pane: null, axis: open === "{" ? "row" : "col", children };
  }
  r.expect(",");
  return { cols, rows, x, y, pane: `%${r.number()}`, axis: null, children: [] };
}

/** Parses a full layout string (with checksum). Null when it is malformed or
 *  its checksum does not match. */
export function parseLayout(layout: string): LayoutCell | null {
  if (layout.length > MAX_LAYOUT_LENGTH || layout.length < 8) return null;
  const comma = layout.indexOf(",");
  if (comma !== 4 || !/^[0-9a-f]{4}$/.test(layout.slice(0, 4))) return null;
  const body = layout.slice(5);
  if (layoutChecksum(body) !== parseInt(layout.slice(0, 4), 16)) return null;
  try {
    const reader = new Reader(body);
    const root = cell(reader, 0);
    if (reader.at !== body.length) return null;
    return root;
  } catch {
    return null;
  }
}

export function cellPanes(root: LayoutCell): LayoutCell[] {
  return root.pane !== null ? [root] : root.children.flatMap(cellPanes);
}

/** First pane in reading order under a cell. */
export function firstPane(node: LayoutCell): string {
  return cellPanes(node)[0].pane as string;
}

/** What the app needs to know about one split of the tmux layout. */
export interface SplitInfo {
  id: string;
  axis: "row" | "col";
  /** Size in cells along the split axis of the first part, the rest, and the whole. */
  first: number;
  total: number;
  /** A pane in the first part (resize-pane's target). */
  target: string;
}

function span(node: LayoutCell, axis: "row" | "col"): number {
  return axis === "row" ? node.cols : node.rows;
}

/** The app's binary pane tree for a tmux layout (n-ary nodes fold to the
 *  right). Leaf ids come from `paneId`, split ids are stable per place in the
 *  window, so a layout change that keeps the shape keeps the ids. */
export function toPaneTree(
  root: LayoutCell,
  window: string,
  paneId: (pane: string) => string,
): { tree: PaneNode; splits: SplitInfo[] } {
  const splits: SplitInfo[] = [];
  const build = (node: LayoutCell, path: string): PaneNode => {
    if (node.pane !== null) return { type: "leaf", id: paneId(node.pane) };
    const axis = node.axis as "row" | "col";
    const fold = (index: number, p: string): PaneNode => {
      const head = node.children[index];
      if (index === node.children.length - 1) return build(head, p);
      const rest = node.children.slice(index);
      const total = rest.reduce((sum, c) => sum + span(c, axis), 0) + (rest.length - 1);
      const id = `${window}/${p}`;
      splits.push({ id, axis, first: span(head, axis), total, target: firstPane(head) });
      return {
        type: "split",
        id,
        axis,
        // The divider takes one cell between the parts; split it evenly.
        ratio: clampRatio((span(head, axis) + 0.5) / total),
        a: build(head, `${p}.${index}`),
        b: fold(index + 1, `${p}.${index}+`),
      };
    };
    return fold(0, path);
  };
  return { tree: build(root, "r"), splits };
}
