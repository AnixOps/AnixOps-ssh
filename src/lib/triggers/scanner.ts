import type { IMarker } from "@xterm/xterm";
import { TriggerMatcher, type TriggerHit } from "./matcher";
import { MAX_LINE } from "./rules";

/* Reads the lines the terminal has finished (and the one the cursor is on)
   from xterm's buffer, so rules see decoded text: no escape sequences, wrapped
   rows joined, wide characters counted once. Only what is new is read, at
   most MAX_LINES_PER_SCAN lines per pass. */

/** The parts of xterm's `Terminal` this needs, so a headless terminal can stand in for tests. */
export interface ScannedTerminal {
  readonly cols: number;
  readonly buffer: {
    readonly active: {
      readonly type: "normal" | "alternate";
      readonly baseY: number;
      readonly cursorY: number;
      readonly length: number;
      getLine(y: number):
        | {
            readonly isWrapped: boolean;
            readonly length: number;
            getCell(x: number): { getChars(): string; getWidth(): number } | undefined;
          }
        | undefined;
    };
  };
  registerMarker(cursorYOffset?: number): IMarker | undefined;
}

export const MAX_LINES_PER_SCAN = 300;
/** A logical line (wrapped rows joined) is read up to this many rows. */
const MAX_ROWS = Math.ceil(MAX_LINE / 20) + 1;

/** A hit placed on screen: one piece per row it covers. */
export interface PlacedHit extends TriggerHit {
  /** The marker of the row, `x` the first column and `width` the columns; for highlight rules only. */
  pieces: { marker: NonNullable<ReturnType<ScannedTerminal["registerMarker"]>>; x: number; width: number }[];
  /** The line's text, for notifications and for the secret-prompt check by the caller. */
  line: string;
}

interface Logical {
  startY: number;
  endY: number;
  text: string;
  /** Row, first column and end column (exclusive) of every UTF-16 unit of `text`. */
  rows: number[];
  cols: number[];
  ends: number[];
}

function readLogical(terminal: ScannedTerminal, y: number): Logical | null {
  const buffer = terminal.buffer.active;
  let startY = y;
  while (startY > 0 && buffer.getLine(startY)?.isWrapped && y - startY < MAX_ROWS) startY -= 1;
  let text = "";
  const rows: number[] = [];
  const cols: number[] = [];
  const ends: number[] = [];
  let endY = startY;
  for (let row = startY; row < buffer.length && row - startY < MAX_ROWS; row += 1) {
    const line = buffer.getLine(row);
    if (!line) break;
    if (row > startY && !line.isWrapped) break;
    endY = row;
    // A blank cell reads as a space; trailing blanks of the last row are trimmed below.
    for (let x = 0; x < Math.min(line.length, terminal.cols); x += 1) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || " ";
      for (let unit = 0; unit < chars.length; unit += 1) {
        text += chars[unit];
        rows.push(row);
        cols.push(x);
        ends.push(x + cell.getWidth());
      }
    }
  }
  const trimmed = text.replace(/\s+$/, "");
  return { startY, endY, text: trimmed, rows: rows.slice(0, trimmed.length), cols: cols.slice(0, trimmed.length), ends: ends.slice(0, trimmed.length) };
}

export class BufferScanner {
  private frontier: ReturnType<ScannedTerminal["registerMarker"]>;
  /** Hits already reported for the line the frontier is on (it may be scanned again as it grows). */
  private seen = new Set<string>();
  private seenLine = -1;

  constructor(
    private readonly terminal: ScannedTerminal,
    private readonly matcher: TriggerMatcher,
  ) {
    const buffer = terminal.buffer.active;
    // Whatever the terminal already holds when it starts is not read.
    this.moveFrontier(buffer.baseY + buffer.cursorY);
  }

  dispose(): void {
    this.frontier?.dispose();
    this.frontier = undefined;
  }

  /** Reads what is new since the last call and returns the hits. */
  scan(): PlacedHit[] {
    const buffer = this.terminal.buffer.active;
    // A full-screen program redraws the same cells all the time: nothing to read there.
    // (The frontier marker stays on the normal screen, where the shell comes back to it.)
    if (buffer.type === "alternate") return [];
    const cursor = buffer.baseY + buffer.cursorY;
    if (this.matcher.size === 0) {
      this.moveFrontier(cursor);
      return [];
    }
    // A lost frontier (trimmed scrollback, a reset) means a burst: read its last lines.
    let y = this.frontier && !this.frontier.isDisposed && this.frontier.line >= 0 ? this.frontier.line : cursor - MAX_LINES_PER_SCAN;
    if (y < 0) y = 0;
    if (y > cursor) y = cursor;
    if (cursor - y > MAX_LINES_PER_SCAN) y = cursor - MAX_LINES_PER_SCAN;
    const hits: PlacedHit[] = [];
    let scanned = 0;
    while (y <= cursor && scanned < MAX_LINES_PER_SCAN + MAX_ROWS) {
      const logical = readLogical(this.terminal, y);
      if (!logical) break;
      if (this.seenLine !== logical.startY) {
        this.seen.clear();
        this.seenLine = logical.startY;
      }
      const atCursor = logical.endY >= cursor;
      for (const hit of this.matcher.scan(logical.text)) {
        const key = `${hit.rule.id}:${hit.start}:${hit.text}`;
        if (this.seen.has(key)) continue;
        this.seen.add(key);
        hits.push(this.place(hit, logical, cursor));
      }
      scanned += logical.endY - y + 1;
      if (atCursor) {
        y = logical.startY;
        break;
      }
      y = logical.endY + 1;
    }
    this.moveFrontier(y, cursor);
    return hits;
  }

  private place(hit: TriggerHit, logical: Logical, cursor: number): PlacedHit {
    const pieces: PlacedHit["pieces"] = [];
    if (hit.rule.action === "highlight" && !hit.held) {
      let row = -1;
      let from = 0;
      let width = 0;
      const flush = () => {
        const marker = row >= 0 ? this.terminal.registerMarker(row - cursor) : undefined;
        if (marker) pieces.push({ marker, x: from, width });
      };
      for (let i = hit.start; i < hit.end && pieces.length < 4; i += 1) {
        const at = logical.rows[i];
        if (at !== row) {
          flush();
          row = at;
          from = logical.cols[i];
          width = 0;
        }
        width = Math.max(width, logical.ends[i] - from);
      }
      flush();
    }
    return { ...hit, pieces, line: logical.text };
  }

  /** Keeps a marker on the first line that is not final, so trimmed scrollback does not shift it. */
  private moveFrontier(y: number, cursor = y) {
    this.frontier?.dispose();
    this.frontier = this.terminal.registerMarker(y - cursor);
  }
}
