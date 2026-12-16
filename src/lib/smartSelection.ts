/* Smart selection (iTerm2's Smart Selection): the token under the pointer —
   a URL, a path, an address, a hash — chosen by rules tried in a fixed order.

   Everything here is pure: the rules work on a line of text, and the buffer
   helper turns terminal cells into that text and back. Paths and names are
   ASCII on purpose: a CJK character next to a token ("位于/etc/hosts中") ends
   it, as the surrounding sentence is not part of the path. */

export type SmartKind = "url" | "email" | "uuid" | "ipv6" | "ipv4" | "hostport" | "hash" | "path" | "quoted";

export interface SmartToken {
  kind: SmartKind;
  /** UTF-16 range [start, end) in the line. */
  start: number;
  end: number;
  text: string;
}

interface Span {
  start: number;
  end: number;
}

/** A line is never searched past this many characters, so a huge wrapped line cannot stall a click. */
export const SMART_LINE_LIMIT = 4096;

const TRAILING_PUNCTUATION = /[.,;:!?'")\]}>]+$/;

/** Drops sentence punctuation that follows a token, keeping a closing bracket that has its opener. */
function trimTail(text: string): string {
  let result = text;
  for (;;) {
    const match = TRAILING_PUNCTUATION.exec(result);
    if (!match) return result;
    const last = result[result.length - 1];
    const opener = last === ")" ? "(" : last === "]" ? "[" : last === "}" ? "{" : null;
    if (opener && result.split(opener).length === result.split(last).length) return result;
    result = result.slice(0, -1);
  }
}

function each(text: string, pattern: RegExp, accept: (match: RegExpExecArray) => Span | null): Span[] {
  const spans: Span[] = [];
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (match[0] === "") {
      pattern.lastIndex += 1;
      continue;
    }
    const span = accept(match);
    if (span && span.end > span.start) spans.push(span);
  }
  return spans;
}

const trimmed = (match: RegExpExecArray): Span => ({ start: match.index, end: match.index + trimTail(match[0]).length });

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const FILE_EXTENSIONS = new Set(
  "rs py js ts tsx jsx mjs cjs go c h cc cpp hpp java kt rb php cs sh bash zsh md txt json yaml yml toml ini conf cfg log lock css html xml sql swift lua pl".split(" "),
);

function validPort(text: string): boolean {
  const port = Number(text);
  return port >= 1 && port <= 65535;
}

/** Rules in precedence order: the first rule with a token under the pointer wins. */
const rules: { kind: SmartKind; find: (text: string) => Span[] }[] = [
  {
    kind: "url",
    find: (text) =>
      each(text, /\b(?:https?|ftp|sftp|ssh|file):\/\/[^\s<>"'`　-〿＀-￯一-鿿]+/g, trimmed),
  },
  {
    kind: "email",
    find: (text) =>
      each(text, /(?<![\w.%+-])[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w-])/g, (m) => ({
        start: m.index,
        end: m.index + m[0].length,
      })),
  },
  {
    kind: "uuid",
    find: (text) =>
      each(text, /(?<![\w-])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![\w-])/g, (m) => ({
        start: m.index,
        end: m.index + m[0].length,
      })),
  },
  {
    kind: "ipv6",
    find: (text) =>
      each(text, /(?<![\w:.])(?:\[[0-9a-fA-F:.]{2,45}\](?::\d{1,5})?|(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4})(?![\w:])/g, (m) => {
        const body = m[0].startsWith("[") ? m[0].slice(1, m[0].indexOf("]")) : m[0];
        const groups = body.split(":");
        // "12:30:45" is a time: an address has "::" or all eight groups.
        const valid = body.includes("::") ? body.split("::").length === 2 : groups.length === 8;
        if (!valid || groups.some((group) => group.length > 4 && !group.includes("."))) return null;
        if (m[0].startsWith("[") && m[0].includes("]:") && !validPort(m[0].slice(m[0].indexOf("]:") + 2))) {
          return { start: m.index, end: m.index + m[0].indexOf("]") + 1 };
        }
        return { start: m.index, end: m.index + m[0].length };
      }),
  },
  {
    kind: "ipv4",
    find: (text) =>
      each(text, new RegExp(`(?<![\\w.])(?:${OCTET}\\.){3}${OCTET}(?::\\d{1,5})?(?![\\w]|\\.\\d)`, "g"), (m) => {
        const colon = m[0].indexOf(":");
        const end = colon >= 0 && !validPort(m[0].slice(colon + 1)) ? colon : m[0].length;
        return { start: m.index, end: m.index + end };
      }),
  },
  {
    kind: "hostport",
    find: (text) =>
      each(text, /(?<![\w.@/:-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?:\d{1,5}(?![\w:])/g, (m) => {
        const [host, port] = m[0].split(":");
        if (!validPort(port) || !/[A-Za-z]/.test(host)) return null;
        const labels = host.split(".");
        // main.rs:42 and Error:5 are not hosts: a dotted name must not end in
        // a source extension, and a bare name needs a plausible service port.
        if (labels.length > 1 && FILE_EXTENSIONS.has(labels[labels.length - 1].toLowerCase())) return null;
        if (labels.length === 1 && host.toLowerCase() !== "localhost" && Number(port) < 1024) return null;
        return { start: m.index, end: m.index + m[0].length };
      }),
  },
  {
    kind: "hash",
    find: (text) =>
      each(text, /(?<![\w-])[0-9a-f]{7,64}(?![\w-])/g, (m) => {
        const hash = m[0];
        const long = hash.length === 40 || hash.length === 64;
        // Digits and letters both, so a long number or a word is not a hash.
        if (!long && !(/\d/.test(hash) && /[a-f]/.test(hash))) return null;
        if (hash.length > 40 && hash.length !== 64) return null;
        return { start: m.index, end: m.index + hash.length };
      }),
  },
  {
    kind: "path",
    find: (text) =>
      each(
        text,
        /(?<![\w/.~:-])(?:~[\w-]*\/|\.{1,2}\/|\/)(?:[\w.@%+=,-]+\/?)*/g,
        (m) => {
          const span = trimmed(m);
          const body = m[0].slice(0, span.end - span.start);
          // A lone "/" or "./" is punctuation, not a path.
          return /^(?:\/|\.{1,2}\/|~[\w-]*\/)$/.test(body) ? null : span;
        },
      ),
  },
  {
    kind: "quoted",
    find: (text) => {
      const spans: Span[] = [];
      const pattern = /"([^"\n]+)"|(?<![\w])'([^'\n]+)'(?![\w])|`([^`\n]+)`/g;
      for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
        const inner = m[1] ?? m[2] ?? m[3];
        // The contents, without the quotes; the quotes count as part of the token for a click.
        spans.push({ start: m.index + 1, end: m.index + 1 + inner.length });
      }
      return spans;
    },
  },
];

/** The token at a character index: the first rule (in the order above) that has a token covering it. */
export function smartTokenAt(line: string, index: number): SmartToken | null {
  if (index < 0 || index >= line.length || line.length > SMART_LINE_LIMIT) return null;
  for (const rule of rules) {
    const hits = rule
      .find(line)
      // A quoted string also answers to its quote marks.
      .filter((span) => (rule.kind === "quoted" ? index >= span.start - 1 && index <= span.end : index >= span.start && index < span.end))
      .sort((a, b) => b.end - b.start - (a.end - a.start));
    if (hits.length > 0) {
      const { start, end } = hits[0];
      return { kind: rule.kind, start, end, text: line.slice(start, end) };
    }
  }
  return null;
}

/** What a token offers in the context menu. */
export type SmartAction = "copy" | "open-url" | "open-in-files" | "quick-connect";

export function smartActions(token: SmartToken): SmartAction[] {
  switch (token.kind) {
    case "url":
      // Only web links open from here; other schemes (ssh://, file://) are copied.
      return /^https?:\/\//i.test(token.text) ? ["open-url", "copy"] : ["copy"];
    case "path":
      return ["open-in-files", "copy"];
    case "ipv4":
    case "ipv6":
    case "hostport":
      return ["quick-connect", "copy"];
    default:
      return ["copy"];
  }
}

/** `host` and `port` of an address token, for quick connect. IPv6 keeps no brackets. */
export function addressOf(token: SmartToken): { host: string; port?: number } | null {
  if (token.kind === "ipv4" || token.kind === "hostport") {
    const colon = token.text.lastIndexOf(":");
    return colon < 0 ? { host: token.text } : { host: token.text.slice(0, colon), port: Number(token.text.slice(colon + 1)) };
  }
  if (token.kind === "ipv6") {
    const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(token.text);
    if (bracket) return { host: bracket[1], port: bracket[2] ? Number(bracket[2]) : undefined };
    return { host: token.text };
  }
  return null;
}

/** The path of a path token, without a leading "~/" resolved: callers decide what "~" means. */
export function pathOf(token: SmartToken): string | null {
  return token.kind === "path" ? token.text : null;
}

/* ---- Terminal cells <-> text ---------------------------------------- */

export interface CellLike {
  getChars(): string;
  getWidth(): number;
}

export interface LineLike {
  readonly isWrapped: boolean;
  getCell(x: number): CellLike | undefined;
}

export interface BufferLike {
  readonly length: number;
  getLine(y: number): LineLike | undefined;
}

/** A logical line (wrapped rows joined) with the cell each character sits in. */
export interface CellText {
  text: string;
  /** First row of the logical line. */
  startRow: number;
  cols: number;
  /** For each UTF-16 unit of `text`, the cell index (row offset * cols + column) where its character starts. */
  cellStart: number[];
  /** ...and the cell index just past it (two cells for a wide character). */
  cellEnd: number[];
}

export function cellText(buffer: BufferLike, row: number, cols: number): CellText | null {
  if (!buffer.getLine(row)) return null;
  let startRow = row;
  while (startRow > 0 && buffer.getLine(startRow)?.isWrapped && row - startRow < 64) startRow -= 1;
  let text = "";
  const cellStart: number[] = [];
  const cellEnd: number[] = [];
  for (let y = startRow; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    if (!line || (y > startRow && !line.isWrapped) || y - startRow >= 64) break;
    for (let x = 0; x < cols; x += 1) {
      const cell = line.getCell(x);
      if (!cell) break;
      const width = cell.getWidth();
      if (width === 0) continue;
      const chars = cell.getChars() || " ";
      for (let unit = 0; unit < chars.length; unit += 1) {
        cellStart.push((y - startRow) * cols + x);
        cellEnd.push((y - startRow) * cols + x + Math.max(1, width));
      }
      text += chars;
    }
  }
  return { text, startRow, cols, cellStart, cellEnd };
}

/** The character index of the cell at (col, row) of the logical line, or -1 on blank space past the text. */
export function indexAtCell(cells: CellText, col: number, row: number): number {
  const cell = (row - cells.startRow) * cells.cols + col;
  for (let i = 0; i < cells.cellStart.length; i += 1) {
    if (cell >= cells.cellStart[i] && cell < cells.cellEnd[i]) return i;
    if (cells.cellStart[i] > cell) break;
  }
  return -1;
}

/** The selection (xterm's `select(column, row, length)`) covering a token. */
export function selectionOf(cells: CellText, token: SmartToken): { col: number; row: number; length: number } {
  const first = cells.cellStart[token.start];
  const last = cells.cellEnd[token.end - 1];
  return { col: first % cells.cols, row: cells.startRow + Math.floor(first / cells.cols), length: last - first };
}

/** The token under a cell, with the selection that covers it. */
export function smartTokenAtCell(
  buffer: BufferLike,
  col: number,
  row: number,
  cols: number,
): { token: SmartToken; selection: { col: number; row: number; length: number } } | null {
  const cells = cellText(buffer, row, cols);
  if (!cells) return null;
  const index = indexAtCell(cells, col, row);
  if (index < 0) return null;
  const token = smartTokenAt(cells.text, index);
  return token ? { token, selection: selectionOf(cells, token) } : null;
}
