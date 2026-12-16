/** What the tracker needs from an xterm marker, so it can be tested without one. */
export interface MarkerLike {
  /** Absolute buffer line; -1 once the line left the scrollback. */
  readonly line: number;
  readonly isDisposed: boolean;
  dispose(): void;
}

export type MarkStatus = "prompt" | "running" | "succeeded" | "failed";

/** Commands kept per terminal; the oldest go first (their markers are disposed). */
export const MAX_COMMANDS = 1000;
/** A command line longer than this is kept cut off (and cannot be typed again). */
export const MAX_COMMAND_LENGTH = 4096;

export interface PromptMark<M extends MarkerLike = MarkerLike> {
  /** Counts up per terminal; a stable handle for the toolbelt's rows. */
  readonly id: number;
  readonly marker: M;
  /** The command that was run from this prompt, once there is one. */
  command: string | null;
  /** The line was longer than MAX_COMMAND_LENGTH and was cut. */
  commandCut: boolean;
  exitCode: number | null;
  status: MarkStatus;
  /** When the command was entered / finished (ms since the epoch). */
  startedAt: number | null;
  endedAt: number | null;
  /** The shell's folder when the command was entered. */
  cwd: string | null;
  /** The first line of the output (where the cursor was when the command started). */
  outputMarker: M | null;
  /** Where the cursor was when the command finished. */
  endMarker: M | null;
  /** The cursor was not at the start of a line then: the last output line is that one. */
  endPartial: boolean;
}

export interface MarkOptions {
  /** Defaults to MAX_COMMANDS. */
  limit?: number;
  now?: () => number;
}

export interface MarkEvents<M extends MarkerLike = MarkerLike> {
  added(mark: PromptMark<M>): void;
  changed(mark: PromptMark<M>): void;
  removed(mark: PromptMark<M>): void;
}

/**
 * One mark per prompt, with the status of the command run from it. A prompt
 * that was repainted (fish does this) or left empty with Enter is replaced
 * by the next one rather than kept.
 */
export class PromptMarks<M extends MarkerLike = MarkerLike> {
  private marks: PromptMark<M>[] = [];
  private nextId = 1;
  private readonly limit: number;
  private readonly now: () => number;

  constructor(
    private readonly events: MarkEvents<M>,
    options: MarkOptions = {},
  ) {
    this.limit = Math.max(1, options.limit ?? MAX_COMMANDS);
    this.now = options.now ?? Date.now;
  }

  all(): readonly PromptMark<M>[] {
    return this.marks;
  }

  promptStart(marker: M): PromptMark<M> {
    const last = this.marks[this.marks.length - 1];
    if (last && last.command === null) this.remove(last);
    const mark: PromptMark<M> = {
      id: this.nextId++,
      marker,
      command: null,
      commandCut: false,
      exitCode: null,
      status: "prompt",
      startedAt: null,
      endedAt: null,
      cwd: null,
      outputMarker: null,
      endMarker: null,
      endPartial: false,
    };
    this.marks.push(mark);
    this.events.added(mark);
    // Past the limit the oldest commands go, with their markers.
    while (this.marks.length > this.limit) this.remove(this.marks[0]);
    return mark;
  }

  /** False when there is no prompt waiting for a command: the caller then
   *  disposes the markers it made for it. */
  commandStart(command: string, extra: { cwd?: string | null; outputMarker?: M | null } = {}): boolean {
    const last = this.marks[this.marks.length - 1];
    if (!last || last.command !== null) return false;
    last.commandCut = command.length > MAX_COMMAND_LENGTH;
    last.command = last.commandCut ? command.slice(0, MAX_COMMAND_LENGTH) : command;
    last.status = "running";
    last.startedAt = this.now();
    last.cwd = extra.cwd ?? null;
    last.outputMarker = extra.outputMarker ?? null;
    this.events.changed(last);
    return true;
  }

  /** False when no command was running (see `commandStart`). */
  commandEnd(exitCode: number | null, extra: { endMarker?: M | null; partial?: boolean } = {}): boolean {
    const last = this.marks[this.marks.length - 1];
    // Not preceded by a command start: the delivery line itself (fish), or a
    // finish whose start was lost.
    if (!last || last.status !== "running") return false;
    last.exitCode = exitCode;
    last.status = exitCode === 0 ? "succeeded" : "failed";
    last.endedAt = this.now();
    last.endMarker = extra.endMarker ?? null;
    last.endPartial = extra.partial ?? false;
    this.events.changed(last);
    return true;
  }

  /** A new shell cannot finish the previous prompt or report its result. */
  resetSession(): void {
    const last = this.marks.at(-1);
    if (last && (last.status === "prompt" || last.status === "running")) this.remove(last);
  }

  /** Forgets marks whose line scrolled out of the buffer. */
  prune(): void {
    for (const mark of [...this.marks]) if (mark.marker.isDisposed || mark.marker.line < 0) this.remove(mark);
  }

  private remove(mark: PromptMark<M>) {
    this.marks = this.marks.filter((other) => other !== mark);
    this.events.removed(mark);
    mark.marker.dispose();
    mark.outputMarker?.dispose();
    mark.endMarker?.dispose();
  }

  /** The commands that ran (or are running), oldest first. */
  commands(): PromptMark<M>[] {
    return this.marks.filter((mark) => mark.command !== null);
  }

  byId(id: number): PromptMark<M> | undefined {
    return this.marks.find((mark) => mark.id === id);
  }

  /**
   * The command whose prompt or output covers `line` (a buffer line): the
   * last prompt that starts at or above it, when a command was run from it.
   * The live prompt (no command yet) and lines above the first prompt have none.
   */
  commandAt(line: number): PromptMark<M> | null {
    let found: PromptMark<M> | null = null;
    for (const mark of this.marks) {
      const start = mark.marker.line;
      if (start >= 0 && start <= line && (found === null || start >= found.marker.line)) found = mark;
    }
    return found && found.command !== null ? found : null;
  }

  /**
   * The lines of a command's output, both ends included, or null when it
   * printed nothing (or has scrolled away). `bottom` is the cursor's line,
   * where the output of a command that is still running ends.
   */
  outputRange(mark: PromptMark<M>, bottom: number): { from: number; to: number } | null {
    const index = this.marks.indexOf(mark);
    if (index < 0 || mark.command === null || mark.marker.line < 0) return null;
    const from = mark.outputMarker && mark.outputMarker.line >= 0 ? mark.outputMarker.line : mark.marker.line + 1;
    let to: number;
    if (mark.endMarker && mark.endMarker.line >= 0) to = mark.endMarker.line - (mark.endPartial ? 0 : 1);
    else {
      const next = this.marks[index + 1];
      if (next && next.marker.line >= 0) to = next.marker.line - 1;
      else if (mark.status === "running") to = bottom;
      else return null;
    }
    return to >= from ? { from, to } : null;
  }

  /**
   * The latest prompt that ran a command, and the line where the prompt after
   * it starts (`null` while it is the last one, so its output runs to the
   * cursor). Used to hand the last command and its output to the assistant.
   */
  lastCommand(): { mark: PromptMark<M>; endLine: number | null } | null {
    for (let i = this.marks.length - 1; i >= 0; i--) {
      const mark = this.marks[i];
      if (mark.command === null || mark.marker.line < 0) continue;
      const next = this.marks[i + 1];
      return { mark, endLine: next && next.marker.line >= 0 ? next.marker.line : null };
    }
    return null;
  }

  /** The buffer line to scroll to for "previous prompt", or null. */
  previous(viewportTop: number): number | null {
    let found: number | null = null;
    for (const mark of this.marks) {
      const line = mark.marker.line;
      if (line >= 0 && line < viewportTop && (found === null || line > found)) found = line;
    }
    return found;
  }

  /** The buffer line for "next prompt", or null when there is none below. */
  next(viewportTop: number): number | null {
    let found: number | null = null;
    for (const mark of this.marks) {
      const line = mark.marker.line;
      if (line > viewportTop && (found === null || line < found)) found = line;
    }
    return found;
  }
}
