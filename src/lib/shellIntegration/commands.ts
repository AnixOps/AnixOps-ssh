import { readLines, type BufferLike } from "@/lib/terminalText";
import type { MarkStatus, PromptMark } from "./marks";

/** One command of the terminal, as the toolbelt and the tooltips show it. */
export interface CommandEntry {
  id: number;
  command: string;
  /** The line was cut at MAX_COMMAND_LENGTH, so it must not be typed again. */
  cut: boolean;
  status: Exclude<MarkStatus, "prompt">;
  exitCode: number | null;
  startedAt: number | null;
  endedAt: number | null;
  /** How long it ran; null while it still runs or when a time is missing. */
  durationMs: number | null;
  cwd: string | null;
}

export function entryOf(mark: PromptMark): CommandEntry | null {
  if (mark.command === null || mark.status === "prompt") return null;
  const started = mark.startedAt;
  const ended = mark.endedAt;
  return {
    id: mark.id,
    command: mark.command,
    cut: mark.commandCut,
    status: mark.status,
    exitCode: mark.exitCode,
    startedAt: started,
    endedAt: ended,
    durationMs: started !== null && ended !== null ? Math.max(0, ended - started) : null,
    cwd: mark.cwd,
  };
}

/** 320 ms, 1.2 s, 2m 05s, 1h 03m: the same in every language. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${pad(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h ${pad(Math.floor((seconds % 3600) / 60))}m`;
}

/** HH:MM:SS in the local time zone, 24-hour clock whatever the locale. */
export function formatClock(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** The entries whose command or folder contains every word of `query` (case ignored). */
export function filterCommands(entries: readonly CommandEntry[], query: string): CommandEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...entries];
  return entries.filter((entry) => {
    const haystack = `${entry.command}\n${entry.cwd ?? ""}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/** Newest first, as the history lists them. */
export function newestFirst<T>(items: readonly T[]): T[] {
  return [...items].reverse();
}

/** What may be typed back into a terminal: one line, no control characters. */
export function typeable(entry: Pick<CommandEntry, "command" | "cut">): boolean {
  if (entry.cut || entry.command.trim() === "") return false;
  for (const char of entry.command) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** The text of the lines `range` covers: wrapped rows joined, blank lines at both ends dropped. */
export function outputText(buffer: BufferLike, range: { from: number; to: number }): string {
  return readLines(buffer, range.from, range.to).replace(/^(?:[ \t]*\n)+/, "").replace(/(?:\n[ \t]*)+$/, "");
}

/** The range without the empty rows at its end (they would select as blank lines). */
export function trimRange(buffer: BufferLike, range: { from: number; to: number }): { from: number; to: number } | null {
  let { from, to } = range;
  const blank = (y: number) => (buffer.getLine(y)?.translateToString(true) ?? "") === "";
  while (to >= from && blank(to)) to--;
  while (from <= to && blank(from)) from++;
  return to >= from ? { from, to } : null;
}
