import type { IDecoration, IMarker, Terminal } from "@xterm/xterm";
import { t } from "@/lib/i18n";
import { pushDir, RECENT_DIRS_LIMIT } from "@/lib/recentDirs";
import { ShellIntegrationLineSource } from "./lineSource";
import { entryOf, formatClock, formatDuration, outputText, trimRange, type CommandEntry } from "./commands";
import { PromptMarks, type PromptMark } from "./marks";
import { INTEGRATION_OSC, parseIntegrationOsc, parseOsc7, type IntegrationEvent } from "./osc";

/** The last command the shell reported, with where its output sits in the buffer. */
export interface ReportedCommand {
  command: string;
  exitCode: number | null;
  /** The buffer line of its prompt. */
  promptLine: number;
  /** The line of the next prompt, or null when this is the latest one. */
  nextPromptLine: number | null;
}

/** What the view shows of the marks (Settings → Terminal). */
export interface MarkDisplay {
  /** The gutter bar at each prompt. */
  marks: boolean;
  /** The start time at the right edge of each prompt line, where it fits. */
  timestamps: boolean;
}

/** The terminal's commands, for the toolbelt, the palette and the menus. */
export interface TerminalCommands {
  /** The shell's script is loaded, so prompts, commands and exit codes are reported. */
  integrated(): boolean;
  /** Changes whenever `list()` or `integrated()` may have. */
  version(): number;
  subscribe(listener: () => void): () => void;
  /** The commands that ran, oldest first. */
  list(): CommandEntry[];
  /** The folder of the shell now, when it reports one. */
  cwd(): string | undefined;
  /** The folders this terminal visited, newest first. */
  visitedDirs(): string[];
  /** The id of the command whose prompt or output covers a buffer line. */
  commandAtLine(line: number): number | null;
  /** The command most recently run (may still run). */
  lastId(): number | null;
  /** Scrolls so the command's prompt is at the top. */
  reveal(id: number): boolean;
  /** The output as plain text; null when there is none (or it scrolled away). */
  output(id: number): string | null;
  /** Selects the output in the terminal; false when there is none. */
  selectOutput(id: number): boolean;
  /** Scrolls to the previous or next prompt; false when there is none that way. */
  jump(direction: "previous" | "next"): boolean;
}

export interface ShellIntegrationHandle extends TerminalCommands {
  /** The last command run from a marked prompt; null without shell integration. */
  lastCommand(): ReportedCommand | null;
  /** The command still running from the last prompt; null when the shell is
   *  at a prompt or does not report it. */
  running(): string | null;
  /** Shows or hides the gutter bars and the times. */
  display(next: MarkDisplay): void;
  /** Discard live shell state while preserving completed command history. */
  resetSession(): void;
  dispose(): void;
}

/** Width of the time at a prompt's right edge, in cells (`HH:MM:SS`). */
const STAMP_CELLS = 8;

/** The first cell after the last character on a buffer line. */
export function usedCells(terminal: Pick<Terminal, "cols" | "buffer">, line: number): number {
  const row = terminal.buffer.active.getLine(line);
  if (!row) return 0;
  for (let x = terminal.cols - 1; x >= 0; x--) {
    const cell = row.getCell(x);
    if (cell && cell.getChars() !== "") return x + Math.max(1, cell.getWidth());
  }
  return 0;
}

/** The gutter bar's tooltip: the command, how it ended, how long it took and when. */
export function markLabel(mark: Pick<PromptMark, "command" | "exitCode" | "status" | "startedAt" | "endedAt">): string {
  const outcome =
    mark.status === "succeeded"
      ? t.commandSucceeded
      : mark.status === "failed"
        ? `${t.exitCode} ${mark.exitCode ?? ""}`.trim()
        : mark.status === "running"
          ? t.commandRunning
          : "";
  const took = mark.startedAt !== null && mark.endedAt !== null ? `${t.commandTook} ${formatDuration(Math.max(0, mark.endedAt - mark.startedAt))}` : "";
  const finished = mark.endedAt !== null ? `${t.commandFinishedAt} ${formatClock(mark.endedAt)}` : mark.startedAt !== null ? `${t.commandStartedAt} ${formatClock(mark.startedAt)}` : "";
  const first = mark.command?.trim() ?? "";
  const second = [outcome, took, finished].filter(Boolean).join(" · ");
  return [first, second].filter(Boolean).join("\n");
}

/**
 * Listens for the shell integration's OSC sequence on `terminal`, feeds the
 * line source, and draws one gutter bar per prompt that shows how its command
 * ended (success and danger tokens; see `.prompt-mark` in index.css), and
 * optionally the time each command started. The commands are kept (the last
 * MAX_COMMANDS) whether or not they are drawn.
 */
export function attachShellIntegration(
  terminal: Terminal,
  source: ShellIntegrationLineSource,
  /** Told of every event after the marks and the line source have it (tab status, alerts). */
  onEvent: (event: IntegrationEvent) => void = () => {},
  initial: MarkDisplay = { marks: true, timestamps: false },
): ShellIntegrationHandle {
  type Drawn = { gutter: IDecoration | null; stamp: IDecoration | null; gutterEl: HTMLElement | null; stampEl: HTMLElement | null };
  const drawn = new Map<PromptMark<IMarker>, Drawn>();
  let shown = initial;
  let version = 0;
  const listeners = new Set<() => void>();
  const visited: string[] = [];
  const changed = () => {
    version++;
    for (const listener of [...listeners]) listener();
  };

  const paintGutter = (mark: PromptMark<IMarker>, element: HTMLElement) => {
    // xterm gives the element its own classes (position); only ours change.
    element.classList.remove("prompt-mark-prompt", "prompt-mark-running", "prompt-mark-succeeded", "prompt-mark-failed");
    element.classList.add("prompt-mark", `prompt-mark-${mark.status}`);
    const label = markLabel(mark);
    if (label) element.title = label;
    else element.removeAttribute("title");
  };
  // The time shows only where it covers no text: the room right of what is on
  // the prompt line (the gutter's tooltip always has the time).
  const paintStamp = (mark: PromptMark<IMarker>, element: HTMLElement) => {
    element.classList.add("prompt-stamp");
    // xterm leaves the side unset for an offset of 0, which would put it at the left.
    element.style.right = "0";
    element.style.left = "auto";
    element.setAttribute("aria-hidden", "true");
    element.textContent = mark.startedAt !== null ? formatClock(mark.startedAt) : "";
    const line = mark.marker.line;
    const fits = line >= 0 && usedCells(terminal, line) + 1 <= terminal.cols - STAMP_CELLS;
    element.style.visibility = fits && mark.startedAt !== null ? "visible" : "hidden";
  };

  const draw = (mark: PromptMark<IMarker>) => {
    if (mark.marker.isDisposed) return;
    let entry = drawn.get(mark);
    if (!entry) drawn.set(mark, (entry = { gutter: null, stamp: null, gutterEl: null, stampEl: null }));
    const current = entry;
    if (shown.marks && !current.gutter) {
      const decoration = terminal.registerDecoration({ marker: mark.marker, x: 0, width: 1, height: 1 });
      if (decoration) {
        current.gutter = decoration;
        decoration.onRender((element) => {
          current.gutterEl = element;
          paintGutter(mark, element);
        });
      }
    }
    if (shown.timestamps && !current.stamp) {
      const decoration = terminal.registerDecoration({ marker: mark.marker, anchor: "right", x: 0, width: STAMP_CELLS, height: 1 });
      if (decoration) {
        current.stamp = decoration;
        decoration.onRender((element) => {
          current.stampEl = element;
          paintStamp(mark, element);
        });
      }
    }
  };
  const undraw = (mark: PromptMark<IMarker>) => {
    const entry = drawn.get(mark);
    entry?.gutter?.dispose();
    entry?.stamp?.dispose();
    drawn.delete(mark);
  };

  const marks = new PromptMarks<IMarker>({
    added(mark) {
      draw(mark);
      changed();
    },
    changed(mark) {
      const entry = drawn.get(mark);
      if (entry?.gutterEl) paintGutter(mark, entry.gutterEl);
      if (entry?.stampEl) paintStamp(mark, entry.stampEl);
      changed();
    },
    removed(mark) {
      undraw(mark);
      changed();
    },
  });

  const rememberDir = (path: string) => {
    const next = pushDir(visited, path, RECENT_DIRS_LIMIT);
    if (next.join("\n") === visited.join("\n")) return;
    visited.splice(0, visited.length, ...next);
    changed();
  };

  const handler = terminal.parser.registerOscHandler(INTEGRATION_OSC, (data) => {
    const event = parseIntegrationOsc(data);
    if (!event) return true;
    // The folder the command runs in is the one the shell reported before it.
    const folder = source.cwd();
    source.handle(event);
    if (event.kind === "promptStart") {
      const marker = terminal.registerMarker(0);
      if (marker) marks.promptStart(marker);
    } else if (event.kind === "commandStart") {
      // The cursor is on the line where the output starts.
      const outputMarker = terminal.registerMarker(0);
      if (!marks.commandStart(event.command, { cwd: folder ?? null, outputMarker })) outputMarker.dispose();
    } else if (event.kind === "commandEnd") {
      const endMarker = terminal.registerMarker(0);
      if (!marks.commandEnd(event.exitCode, { endMarker, partial: terminal.buffer.active.cursorX > 0 })) endMarker.dispose();
    } else if (event.kind === "cwd") rememberDir(event.path);
    else if (event.kind === "ready") changed();
    onEvent(event);
    return true;
  });
  // A shell without the script may still say where it is (OSC 7).
  const cwdReport = terminal.parser.registerOscHandler(7, (data) => {
    const path = parseOsc7(data);
    if (path) {
      source.handle({ kind: "cwd", path });
      rememberDir(path);
    }
    return true;
  });
  const parsed = terminal.onWriteParsed(() => marks.prune());

  const bottomLine = () => terminal.buffer.active.baseY + terminal.buffer.active.cursorY;
  const rangeOf = (id: number) => {
    const mark = marks.byId(id);
    const range = mark ? marks.outputRange(mark, bottomLine()) : null;
    return range ? trimRange(terminal.buffer.active, range) : null;
  };

  return {
    lastCommand() {
      const found = marks.lastCommand();
      if (!found || found.mark.command === null) return null;
      return {
        command: found.mark.command,
        exitCode: found.mark.exitCode,
        promptLine: found.mark.marker.line,
        nextPromptLine: found.endLine,
      };
    },
    running() {
      const last = marks.all().at(-1);
      return last?.status === "running" ? last.command : null;
    },
    integrated: () => source.isActive(),
    version: () => version,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    list() {
      return marks.commands().flatMap((mark) => entryOf(mark) ?? []);
    },
    cwd: () => source.cwd(),
    visitedDirs: () => [...visited],
    commandAtLine: (line) => marks.commandAt(line)?.id ?? null,
    lastId: () => marks.commands().at(-1)?.id ?? null,
    reveal(id) {
      const mark = marks.byId(id);
      if (!mark || mark.marker.line < 0) return false;
      terminal.scrollToLine(mark.marker.line);
      return true;
    },
    output(id) {
      const range = rangeOf(id);
      return range ? outputText(terminal.buffer.active, range) : null;
    },
    selectOutput(id) {
      const range = rangeOf(id);
      if (!range) return false;
      terminal.selectLines(range.from, range.to);
      return true;
    },
    display(next) {
      if (next.marks === shown.marks && next.timestamps === shown.timestamps) return;
      shown = next;
      for (const mark of marks.all()) {
        const entry = drawn.get(mark);
        if (entry && !shown.marks) {
          entry.gutter?.dispose();
          entry.gutter = entry.gutterEl = null;
        }
        if (entry && !shown.timestamps) {
          entry.stamp?.dispose();
          entry.stamp = entry.stampEl = null;
        }
        draw(mark);
      }
    },
    jump(direction) {
      const top = terminal.buffer.active.viewportY;
      const line = direction === "previous" ? marks.previous(top) : marks.next(top);
      if (line === null) {
        if (direction === "next") terminal.scrollToBottom();
        return false;
      }
      terminal.scrollToLine(line);
      return true;
    },
    resetSession() {
      source.resetSession();
      marks.resetSession();
      changed();
    },
    dispose() {
      handler.dispose();
      cwdReport.dispose();
      parsed.dispose();
      for (const mark of [...drawn.keys()]) undraw(mark);
      listeners.clear();
    },
  };
}
