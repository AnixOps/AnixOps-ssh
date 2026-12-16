/* Copy mode (iTerm2 Copy Mode, tmux copy-mode-vi): a keyboard cursor over the
   terminal's buffer, with vi motions, character and line selection, search and
   copy. The reducer is pure over a small view of the buffer, so the motions are
   tested without a terminal; the view code only applies what it returns. */

/** What the reducer reads of the terminal. Rows are absolute buffer rows. */
export interface CopyBuffer {
  /** Rows in the buffer, scrollback included. */
  readonly length: number;
  readonly cols: number;
  /** Rows the window shows; half and full page moves use it. */
  readonly rows: number;
  /** The characters of a row, one entry per cell: "" for the second half of a wide character, " " for an empty cell. */
  cells(row: number): readonly string[];
}

export interface CopyState {
  x: number;
  y: number;
  /** Where a selection started; null without one. */
  anchor: { x: number; y: number } | null;
  select: "none" | "char" | "line";
}

export type CopyEffect =
  | { type: "copy" }
  | { type: "exit" }
  | { type: "search"; direction: "forward" | "backward" }
  | { type: "repeat-search"; reverse: boolean };

export interface CopyKey {
  key: string;
  ctrl?: boolean;
}

export interface CopyStep {
  state: CopyState;
  effect?: CopyEffect;
  /** False when the key means nothing in copy mode (it is still not sent to the host). */
  handled: boolean;
}

export function startCopyMode(cursor: { x: number; y: number }, buffer: CopyBuffer): CopyState {
  return snap({ x: cursor.x, y: cursor.y, anchor: null, select: "none" }, buffer);
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Keeps the cursor on a character's first cell, inside the buffer. */
function snap(state: CopyState, buffer: CopyBuffer): CopyState {
  const y = clamp(state.y, 0, Math.max(0, buffer.length - 1));
  let x = clamp(state.x, 0, buffer.cols - 1);
  const cells = buffer.cells(y);
  while (x > 0 && cells[x] === "") x -= 1;
  return { ...state, x, y };
}

type CharClass = 0 | 1 | 2;

/** Blank, word (letters, digits, underscore, and CJK as one word), punctuation. */
function classOf(char: string | undefined): CharClass {
  if (char === undefined || char.trim() === "") return 0;
  return /[\p{L}\p{N}_]/u.test(char) ? 1 : 2;
}

class Walker {
  constructor(private readonly buffer: CopyBuffer) {}
  get end() {
    return this.buffer.length * this.buffer.cols - 1;
  }
  row(position: number) {
    return Math.floor(position / this.buffer.cols);
  }
  cls(position: number): CharClass {
    const row = this.row(position);
    const char = this.buffer.cells(row)[position % this.buffer.cols];
    // The second half of a wide character takes its first half's class.
    return char === "" ? this.cls(position - 1) : classOf(char);
  }
  next(position: number) {
    let p = position + 1;
    while (p < this.end && this.buffer.cells(this.row(p))[p % this.buffer.cols] === "") p += 1;
    return Math.min(p, this.end);
  }
  prev(position: number) {
    let p = position - 1;
    while (p > 0 && this.buffer.cells(this.row(p))[p % this.buffer.cols] === "") p -= 1;
    return Math.max(p, 0);
  }
}

function toPosition(state: CopyState, cols: number) {
  return state.y * cols + state.x;
}

function fromPosition(state: CopyState, position: number, cols: number): CopyState {
  return { ...state, x: position % cols, y: Math.floor(position / cols) };
}

/** `w`: the start of the next word. A row end ends a word. */
function wordForward(state: CopyState, buffer: CopyBuffer): number {
  const walk = new Walker(buffer);
  let p = toPosition(state, buffer.cols);
  const row = walk.row(p);
  const cls = walk.cls(p);
  if (cls !== 0) while (p < walk.end && walk.cls(p) === cls && walk.row(p) === row) p = walk.next(p);
  while (p < walk.end && walk.cls(p) === 0) p = walk.next(p);
  return p;
}

/** `b`: the start of this word, or of the one before. */
function wordBackward(state: CopyState, buffer: CopyBuffer): number {
  const walk = new Walker(buffer);
  let p = walk.prev(toPosition(state, buffer.cols));
  while (p > 0 && walk.cls(p) === 0) p = walk.prev(p);
  const cls = walk.cls(p);
  while (p > 0) {
    const before = walk.prev(p);
    if (walk.cls(before) !== cls || walk.row(before) !== walk.row(p)) break;
    p = before;
  }
  return p;
}

/** `e`: the end of this word, or of the next one. */
function wordEnd(state: CopyState, buffer: CopyBuffer): number {
  const walk = new Walker(buffer);
  let p = walk.next(toPosition(state, buffer.cols));
  while (p < walk.end && walk.cls(p) === 0) p = walk.next(p);
  const cls = walk.cls(p);
  while (p < walk.end) {
    const after = walk.next(p);
    if (walk.cls(after) !== cls || walk.row(after) !== walk.row(p)) break;
    p = after;
  }
  return p;
}

function firstNonBlank(row: number, buffer: CopyBuffer): number {
  const cells = buffer.cells(row);
  const index = cells.findIndex((char) => classOf(char) !== 0 && char !== "");
  return index < 0 ? 0 : index;
}

function lastNonBlank(row: number, buffer: CopyBuffer): number {
  const cells = buffer.cells(row);
  for (let x = cells.length - 1; x >= 0; x -= 1) if (cells[x] !== "" && classOf(cells[x]) !== 0) return x;
  return 0;
}

/** One key in copy mode. */
export function copyModeKey(state: CopyState, input: CopyKey, buffer: CopyBuffer): CopyStep {
  const { key, ctrl = false } = input;
  const move = (next: CopyState): CopyStep => ({ state: snap(next, buffer), handled: true });
  const half = Math.max(1, Math.floor(buffer.rows / 2));
  const page = Math.max(1, buffer.rows - 1);
  const toggle = (kind: "char" | "line"): CopyStep => {
    if (state.select === kind) return { state: { ...state, select: "none", anchor: null }, handled: true };
    return { state: { ...state, select: kind, anchor: state.anchor ?? { x: state.x, y: state.y } }, handled: true };
  };

  if (ctrl) {
    switch (key.toLowerCase()) {
      case "u":
        return move({ ...state, y: state.y - half });
      case "d":
        return move({ ...state, y: state.y + half });
      case "b":
        return move({ ...state, y: state.y - page });
      case "f":
        return move({ ...state, y: state.y + page });
      case "c":
        return { state, effect: { type: "exit" }, handled: true };
      default:
        return { state, handled: false };
    }
  }
  switch (key) {
    case "h":
    case "ArrowLeft":
      return move({ ...state, x: state.x - 1 });
    case "l":
    case "ArrowRight": {
      const cells = buffer.cells(state.y);
      const step = cells[state.x + 1] === "" ? 2 : 1;
      return move({ ...state, x: Math.min(buffer.cols - 1, state.x + step) });
    }
    case "j":
    case "ArrowDown":
      return move({ ...state, y: state.y + 1 });
    case "k":
    case "ArrowUp":
      return move({ ...state, y: state.y - 1 });
    case "w":
      return move(fromPosition(state, wordForward(state, buffer), buffer.cols));
    case "b":
      return move(fromPosition(state, wordBackward(state, buffer), buffer.cols));
    case "e":
      return move(fromPosition(state, wordEnd(state, buffer), buffer.cols));
    case "0":
    case "Home":
      return move({ ...state, x: 0 });
    case "^":
      return move({ ...state, x: firstNonBlank(state.y, buffer) });
    case "$":
    case "End":
      return move({ ...state, x: lastNonBlank(state.y, buffer) });
    case "g":
      return move({ ...state, y: 0, x: 0 });
    case "G":
      return move({ ...state, y: buffer.length - 1, x: 0 });
    case "PageUp":
      return move({ ...state, y: state.y - page });
    case "PageDown":
      return move({ ...state, y: state.y + page });
    case "v":
      return toggle("char");
    case "V":
      return toggle("line");
    case "y":
    case "Enter":
      return { state, effect: { type: "copy" }, handled: true };
    case "Escape":
    case "q":
      return { state, effect: { type: "exit" }, handled: true };
    case "/":
      return { state, effect: { type: "search", direction: "forward" }, handled: true };
    case "?":
      return { state, effect: { type: "search", direction: "backward" }, handled: true };
    case "n":
      return { state, effect: { type: "repeat-search", reverse: false }, handled: true };
    case "N":
      return { state, effect: { type: "repeat-search", reverse: true }, handled: true };
    default:
      return { state, handled: false };
  }
}

/** The selection to show (xterm's `select(column, row, length)`), or null without one. */
export function copySelection(state: CopyState, buffer: CopyBuffer): { col: number; row: number; length: number } | null {
  if (state.select === "none" || !state.anchor) return null;
  const { cols } = buffer;
  if (state.select === "line") {
    const first = Math.min(state.anchor.y, state.y);
    const last = Math.max(state.anchor.y, state.y);
    return { col: 0, row: first, length: (last - first + 1) * cols };
  }
  const a = state.anchor.y * cols + state.anchor.x;
  const b = state.y * cols + state.x;
  const low = Math.min(a, b);
  const high = Math.max(a, b);
  // The character under the later end is part of the selection, wide or not.
  const wide = buffer.cells(Math.floor(high / cols))[(high % cols) + 1] === "" ? 1 : 0;
  return { col: low % cols, row: Math.floor(low / cols), length: high - low + 1 + wide };
}

/** The viewport top that keeps the cursor row in view; the current top when it already is. */
export function scrollTopFor(cursorRow: number, top: number, rows: number): number {
  if (cursorRow < top) return cursorRow;
  if (cursorRow >= top + rows) return cursorRow - rows + 1;
  return top;
}
