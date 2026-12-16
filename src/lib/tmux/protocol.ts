/* tmux control mode (`tmux -CC`): the line protocol, parsed without any I/O.
   https://github.com/tmux/tmux/wiki/Control-Mode

   The stream is untrusted text from a remote host, so every size is bounded:
   a line past MAX_LINE is dropped (and reported once), a command block keeps
   at most MAX_BLOCK_LINES / MAX_BLOCK_BYTES of its body, and unknown
   notifications are ignored. */

/** The longest line kept. tmux splits pane output into pieces well below this. */
export const MAX_LINE = 64 * 1024;
export const MAX_BLOCK_LINES = 20_000;
export const MAX_BLOCK_BYTES = 4 * 1024 * 1024;

/** The marker `tmux -CC` prints when it enters control mode (DCS 1000 p). */
export const CONTROL_START = "\x1bP1000p";
/** The string terminator tmux prints after `%exit`. */
export const CONTROL_END = "\x1b\\";

export type ControlEvent =
  | {
      kind: "block";
      time: number;
      number: number;
      ok: boolean;
      /** Flag bit 1: the reply to a command this client sent. Blocks tmux starts itself
       *  (the one that opens the session) carry 0 and answer nothing. */
      fromClient: boolean;
      lines: string[];
      truncated: boolean;
    }
  | { kind: "output"; pane: string; data: Uint8Array; extended: boolean; age: number | null }
  | { kind: "window-add"; window: string; linked: boolean }
  | { kind: "window-close"; window: string; linked: boolean }
  | { kind: "window-renamed"; window: string; name: string; linked: boolean }
  | { kind: "window-pane-changed"; window: string; pane: string }
  | { kind: "layout-change"; window: string; layout: string; visibleLayout: string | null; flags: string }
  | { kind: "session-changed"; session: string; name: string }
  | { kind: "session-renamed"; session: string; name: string }
  | { kind: "session-window-changed"; session: string; window: string }
  | { kind: "sessions-changed" }
  | { kind: "pane-mode-changed"; pane: string }
  | { kind: "pause"; pane: string }
  | { kind: "continue"; pane: string }
  | { kind: "exit"; reason: string }
  /** A line that was longer than MAX_LINE and was dropped. */
  | { kind: "oversize"; length: number };

const PANE = /^%\d+$/;
const WINDOW = /^@\d+$/;
const SESSION = /^\$\d+$/;

/** `\NNN` (three octal digits) becomes that byte; everything else is the
 *  text's own UTF-8. tmux escapes bytes below 32 and the backslash. */
export function unescapeOutput(text: string): Uint8Array {
  const encoder = new TextEncoder();
  // Plain text is the common case.
  if (!text.includes("\\")) return encoder.encode(text);
  const out: number[] = [];
  let run = "";
  const flush = () => {
    if (run) for (const byte of encoder.encode(run)) out.push(byte);
    run = "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && /^[0-3][0-7]{2}$/.test(text.slice(i + 1, i + 4))) {
      flush();
      out.push(parseInt(text.slice(i + 1, i + 4), 8));
      i += 3;
    } else run += ch;
  }
  flush();
  return Uint8Array.from(out);
}

/** The first `count` space separated words, and the rest of the line. */
function words(line: string, count: number): { head: string[]; rest: string } | null {
  const head: string[] = [];
  let at = 0;
  for (let n = 0; n < count; n += 1) {
    const next = line.indexOf(" ", at);
    if (next < 0) {
      head.push(line.slice(at));
      at = line.length;
    } else {
      head.push(line.slice(at, next));
      at = next + 1;
    }
  }
  return { head, rest: line.slice(at) };
}

function guard(line: string): { time: number; number: number; flags: number } | null {
  const parts = line.split(" ");
  if (parts.length < 3) return null;
  const time = Number(parts[1]);
  const number = Number(parts[2]);
  const flags = parts.length > 3 ? Number(parts[3]) : 1;
  if (!Number.isSafeInteger(time) || !Number.isSafeInteger(number) || !Number.isSafeInteger(flags)) return null;
  return { time, number, flags };
}

/** Parses one notification line (one that begins with `%`, outside a block). */
export function parseNotification(line: string): ControlEvent | null {
  const space = line.indexOf(" ");
  const name = space < 0 ? line : line.slice(0, space);
  const args = space < 0 ? "" : line.slice(space + 1);
  switch (name) {
    case "%output": {
      const w = words(args, 1)!;
      if (!PANE.test(w.head[0])) return null;
      return { kind: "output", pane: w.head[0], data: unescapeOutput(w.rest), extended: false, age: null };
    }
    case "%extended-output": {
      // %extended-output %pane age ... : data
      const w = words(args, 2)!;
      if (!PANE.test(w.head[0])) return null;
      const age = Number(w.head[1]);
      // Newer tmux puts "reserved" fields between the age and ":".
      const colon = w.rest.startsWith(": ") ? 0 : w.rest.indexOf(" : ");
      if (!w.rest.startsWith(": ") && colon < 0) return null;
      const data = w.rest.startsWith(": ") ? w.rest.slice(2) : w.rest.slice(colon + 3);
      return {
        kind: "output",
        pane: w.head[0],
        data: unescapeOutput(data),
        extended: true,
        age: Number.isFinite(age) ? age : null,
      };
    }
    case "%window-add":
    case "%unlinked-window-add":
      return WINDOW.test(args) ? { kind: "window-add", window: args, linked: name === "%window-add" } : null;
    case "%window-close":
    case "%unlinked-window-close":
      return WINDOW.test(args) ? { kind: "window-close", window: args, linked: name === "%window-close" } : null;
    case "%window-renamed":
    case "%unlinked-window-renamed": {
      const w = words(args, 1)!;
      return WINDOW.test(w.head[0])
        ? { kind: "window-renamed", window: w.head[0], name: w.rest, linked: name === "%window-renamed" }
        : null;
    }
    case "%window-pane-changed": {
      const [window, pane] = args.split(" ");
      return WINDOW.test(window ?? "") && PANE.test(pane ?? "") ? { kind: "window-pane-changed", window, pane } : null;
    }
    case "%layout-change": {
      const parts = args.split(" ");
      if (parts.length < 2 || !WINDOW.test(parts[0])) return null;
      return {
        kind: "layout-change",
        window: parts[0],
        layout: parts[1],
        visibleLayout: parts[2] ?? null,
        flags: parts[3] ?? "",
      };
    }
    case "%session-changed": {
      const w = words(args, 1)!;
      return SESSION.test(w.head[0]) ? { kind: "session-changed", session: w.head[0], name: w.rest } : null;
    }
    case "%session-renamed": {
      const w = words(args, 1)!;
      return SESSION.test(w.head[0]) ? { kind: "session-renamed", session: w.head[0], name: w.rest } : null;
    }
    case "%session-window-changed": {
      const [session, window] = args.split(" ");
      return SESSION.test(session ?? "") && WINDOW.test(window ?? "")
        ? { kind: "session-window-changed", session, window }
        : null;
    }
    case "%sessions-changed":
      return { kind: "sessions-changed" };
    case "%pane-mode-changed":
      return PANE.test(args) ? { kind: "pane-mode-changed", pane: args } : null;
    case "%pause":
      return PANE.test(args) ? { kind: "pause", pane: args } : null;
    case "%continue":
      return PANE.test(args) ? { kind: "continue", pane: args } : null;
    case "%exit":
      return { kind: "exit", reason: args };
    default:
      // %client-session-changed, %subscription-changed, %paste-buffer-*,
      // %message, %config-error and whatever tmux adds later.
      return null;
  }
}

interface Open {
  time: number;
  number: number;
  flags: number;
  lines: string[];
  bytes: number;
  truncated: boolean;
}

/** Incremental parser: `push` takes the text as it arrives, in any pieces. */
export class ControlParser {
  private partial = "";
  /** Set while dropping the rest of a line that already went past MAX_LINE. */
  private dropping = 0;
  private open: Open | null = null;
  private tail: string | null = null;

  /** What followed the `%exit` line in the text given to `push` (null before it);
   *  it is not control mode any more. */
  takeRest(): string | null {
    const rest = this.tail;
    this.tail = null;
    return rest;
  }

  push(text: string): ControlEvent[] {
    const events: ControlEvent[] = [];
    let at = 0;
    while (at < text.length) {
      const newline = text.indexOf("\n", at);
      const end = newline < 0 ? text.length : newline;
      const piece = text.slice(at, end);
      at = newline < 0 ? text.length : newline + 1;
      if (this.dropping > 0) {
        this.dropping += piece.length;
        if (newline >= 0) {
          events.push({ kind: "oversize", length: this.dropping });
          this.dropping = 0;
        }
        continue;
      }
      if (this.partial.length + piece.length > MAX_LINE) {
        this.partial = "";
        this.dropping = piece.length + 1;
        if (newline >= 0) {
          events.push({ kind: "oversize", length: this.dropping });
          this.dropping = 0;
        }
        continue;
      }
      this.partial += piece;
      if (newline < 0) break;
      const line = this.partial.endsWith("\r") ? this.partial.slice(0, -1) : this.partial;
      this.partial = "";
      this.line(line, events);
      if (events.length > 0 && events[events.length - 1].kind === "exit") {
        this.tail = text.slice(at);
        break;
      }
    }
    return events;
  }

  /** Whether a command block is open (its end has not arrived). */
  inBlock(): boolean {
    return this.open !== null;
  }

  private line(line: string, events: ControlEvent[]): void {
    const open = this.open;
    if (open) {
      if (line.startsWith("%end ") || line.startsWith("%error ")) {
        const g = guard(line);
        if (g && g.number === open.number) {
          this.open = null;
          events.push({
            kind: "block",
            time: open.time,
            number: open.number,
            ok: line.startsWith("%end "),
            fromClient: (open.flags & 1) === 1,
            lines: open.lines,
            truncated: open.truncated,
          });
          return;
        }
      }
      // Everything else is the command's output, even a line like "%3".
      if (open.lines.length >= MAX_BLOCK_LINES || open.bytes + line.length > MAX_BLOCK_BYTES) open.truncated = true;
      else {
        open.lines.push(line);
        open.bytes += line.length + 1;
      }
      return;
    }
    if (!line.startsWith("%")) return;
    if (line.startsWith("%begin ")) {
      const g = guard(line);
      if (g) this.open = { ...g, lines: [], bytes: 0, truncated: false };
      return;
    }
    const event = parseNotification(line);
    if (event) events.push(event);
  }
}

/** Finds the control-mode start marker in terminal output that may arrive in
 *  pieces; the part before it is ordinary terminal text. */
export class StartDetector {
  private held = "";

  /** `text` is what to show, `control` what follows the marker (null: no marker yet). */
  push(chunk: string): { text: string; control: string | null } {
    const all = this.held + chunk;
    this.held = "";
    const at = all.indexOf(CONTROL_START);
    if (at >= 0) return { text: all.slice(0, at), control: all.slice(at + CONTROL_START.length) };
    // Hold back a tail that could be the start of the marker.
    for (let n = Math.min(CONTROL_START.length - 1, all.length); n > 0; n -= 1) {
      if (CONTROL_START.startsWith(all.slice(all.length - n))) {
        this.held = all.slice(all.length - n);
        return { text: all.slice(0, all.length - n), control: null };
      }
    }
    return { text: all, control: null };
  }

  get holding(): boolean {
    return this.held.length > 0;
  }

  /** What was held back (the terminal should see it when nothing else arrives). */
  flush(): string {
    const held = this.held;
    this.held = "";
    return held;
  }
}
